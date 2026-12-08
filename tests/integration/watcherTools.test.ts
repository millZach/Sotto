// @vitest-environment node
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, it, vi } from 'vitest'
import { createAgentRuntime } from '../../src/main/agents/runtime'
import { selectWatcherWorkerModels, WatcherService } from '../../src/main/agents/watcher'
import { antigravityFixture } from '../fixtures/fakeAntigravityFixture'
import { FakeProviderHost } from '../fixtures/fakeProviderHost'
import { testCredentials } from '../fixtures/testCredentials'
import { DEFAULT_SETTINGS } from '../../src/shared/settings'
import { queueHold } from '../../src/main/agents/watcherSendHolds'
import { watcherMessageRequests, watcherRequestLine, watcherRequestNote, watcherTextAsTyped } from '../../src/main/agents/watcherRequestNote'
import { watcherDisplayPrompt } from '../../src/main/agents/watcherMessageDisplay'
import { WATCHER_WAKE_UP_PROMPT, watcherNewsText } from '../../src/main/agents/watcherNews'
import { isWatcherNews, watcherWakeUpNote } from '../../src/main/agents/wakeUp'
import { WatcherPhoneService } from '../../src/main/agents/watcherPhone'
import { RESUME_NOTE } from '../../src/shared/restartResume'
import type { AgentHostSnapshot, AgentThread, ProviderId } from '../../src/shared/agents'
import { WatcherToolServer } from '../../src/main/agents/watcherTools'
import type { BaseBranchChecks } from '../../src/main/agents/watcherComputedState'
import { WATCHER_KEPT_ITEMS_MAX, WATCHER_KEPT_RULES_MAX, WATCHER_NOT_GIT_REASON, WATCHER_PARK_TOOL, watcherParkThreadOutputSchema, watcherRecordSchema, watcherToolSchemas, type WatcherThreadTarget } from '../../src/shared/watcher'
import { countWorkingThreads } from '../../src/shared/workingThreads'
import { workspaceFixture } from '../fixtures/workspaceFixture'
import { agentControlFixture } from '../fixtures/agentControlFixture'
import { deferred } from '../fixtures/deferred'
import { savedWatcherRecord } from '../fixtures/savedWatcher'
import { PIXEL_PNG } from '../fixtures/stagedImages'
import { initializeGitRepository } from '../fixtures/gitRepository'
import { followupStoreOf, storedFollowups } from '../fixtures/followupQueue'
import { FollowupStore } from '../../src/main/agents/followups'
import { watchRoomFixedPoint } from '../fixtures/watcherRoomFixedPoint'
import { drainWorkspace } from '../fixtures/drainWorkspace'
import { ManualScheduler } from '../fixtures/manualScheduler'

/** Ordinary news waits as long as a question does here; #1190's production timing has unit tests. */
const SHORT_BATCH = { quietMs: 2_000, maxMs: 5_000 }

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
async function fixture(history = true, { clock, ...options }: { clock?: ManualScheduler; compactAt?: () => number; settledLookAfterMs?: number; baseBranchChecks?: (url: string) => Promise<BaseBranchChecks>; projectOrigins?: () => Promise<{ projects: { projectId: string; repository: { host: string; owner: string; name: string } | null }[] }> } = {}) {
  const workspace = await workspaceFixture(undefined, { history })
  cleanups.push(workspace.remove)
  const f = await agentControlFixture({ directory: workspace.root, host: workspace.host,
    credentialOptions: { mode: 'unavailable' }, control: { historyEnabled: () => history, watcherEnabled: true } })
  const service = new WatcherService({ ordinaryBatch: SHORT_BATCH, directory: f.root, host: workspace.host, control: f.control,
    ...clock ? { now: clock.now, schedule: clock.schedule } : {},
    historyEnabled: () => history, ...options })
  const tools = new WatcherToolServer(service)
  workspace.host.useWatcherTools(tools)
  // The window passes the room update on unparsed (#1336), so every room this Watcher publishes must be what the parse gives.
  const room = watchRoomFixedPoint(service)
  cleanups.push(async () => {
    room.unsubscribe(); service.close(); await tools.close(); f.control.dispose(); await f.control.closed(); await workspace.stop()
    expect(room.published()).toBeGreaterThan(0); expect(room.failures()).toEqual([])
  })
  await f.control.start()
  await f.control.commandShell({ type: 'connect', provider: 'codex' })
  await service.recover()
  const model = f.control.shell().host.models.find(item => item.providerId === 'codex')!
  const project = f.control.shell().host.projects.find(item => item.providerId === 'codex')!
  const opened = await service.open({ provider: 'codex', modelId: model.id })
  expect(opened).toMatchObject({ status: 'ok' })
  const id = service.state().current!.target.threadId
  // A new Watcher is asked to read its state first (#1189); these tests start from one that has.
  await tools.call(id, 'read_state', {})
  const user = await f.control.commandShell({ type: 'manual-send', threadId: id, draftId: randomUUID(), text: 'Synthetic Watcher user request' })
  expect(user.error).toBeNull()
  const requestId = service.state().requests.at(-1)!.id
  const start = (retryKey = randomUUID()) => ({ requestId, retryKey, project: { hostId: f.control.hostId()!, projectId: project.id }, modelId: model.id,
    title: 'Synthetic worker', workingCopy: { kind: 'shared' as const }, firstPrompt: 'synthetic_worker_secret_64bd92' })
  const call = async (name: keyof typeof watcherToolSchemas, input: unknown) => {
    const result = await tools.call(id, name, input)
    return watcherToolSchemas[name].output.parse(result.structuredContent)
  }
  const native = (threadId: string) => {
    const binding = workspace.registry.byThread(threadId)!
    return workspace.adapters[binding.provider as keyof typeof workspace.adapters].state.threads.find(item => item.id === binding.sessionId)!
  }
  return { ...f, workspace, service, tools, id, requestId, model, project, start, call, native,
    finish: async (threadId: string) => {
      const binding = workspace.registry.byThread(threadId)!
      const native = workspace.adapters[binding.provider as keyof typeof workspace.adapters]
      const thread = native.state.threads.find(item => item.id === binding.sessionId)!
      thread.status = 'idle'; thread.lastTurn = { id: randomUUID(), status: 'completed' }; native.emit()
      await f.control.commandShell({ type: 'refresh', provider: binding.provider as ProviderId })
    } }
}

it('projects the local room and complete get without copying a coordinator shell', async () => {
  const f = await fixture()
  const started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  const before = f.service.state()
  const shell = vi.spyOn(f.control, 'shell').mockImplementation(() => { throw new Error('Room projection read a whole shell') })
  try {
    const room = f.service.state(), complete = f.service.get()
    expect(shell).not.toHaveBeenCalled()
    expect(room).toMatchObject({ current: before.current, currentOptions: before.currentOptions,
      watchedThreads: before.watchedThreads, requests: before.requests, receipts: before.receipts })
    expect(complete).toMatchObject({ status: 'ok', state: { current: before.current,
      currentOptions: before.currentOptions, requests: before.requests, receipts: before.receipts } })
  } finally { shell.mockRestore() }
})

it('creates one current master, attaches exact tools only there, starts and reads without changing selection or user marks', async () => {
  const f = await fixture()
  const selected = f.control.shell().activeThreadId, project = f.control.shell().activeProjectId
  expect(f.control.shell().host.projects.some(item => item.path.includes('watcher'))).toBe(false)
  const input = f.start(), result = await f.call('start_thread', input)
  expect(result).toMatchObject({ status: 'ok', receipt: { deliveryState: 'accepted' }, limits: { promptCount: 1 } })
  if (result.status !== 'ok' || !('target' in result)) throw new Error('start refused')
  expect(f.control.shell().activeThreadId).toBe(selected)
  expect(f.control.shell().activeProjectId).toBe(project)
  const retry = await f.call('start_thread', input)
  expect(retry).toEqual(result)
  expect(f.workspace.adapters.codex.commands.filter(item => item.type === 'send' && item.text === input.firstPrompt)).toHaveLength(1)
  const before = f.control.shell().host.threads.map(thread => thread.finishedUnread)
  const read = await f.call('read_thread', { target: result.target })
  expect(read).toMatchObject({ status: 'ok', messages: [{ text: input.firstPrompt }] })
  expect(f.control.shell().host.threads.map(thread => thread.finishedUnread)).toEqual(before)
  expect(f.control.shell().activeThreadId).toBe(selected)
  expect(await f.tools.mcpServer(result.target.threadId)).toBeUndefined()
  expect(await f.tools.mcpServer(f.id)).toMatchObject({ name: 'sotto_threads' })
  // Sotto's own question card (#2228) and park_thread join the shared tools; neither asks a paired host anything, so neither is in watcherToolSchemas.
  expect(f.tools.definitions.map(item => item.name).sort()).toEqual([...Object.keys(watcherToolSchemas), 'ask_user', 'park_thread'].sort())
  expect((await f.tools.call(f.id, 'answer', { approved: true })).structuredContent).toMatchObject({ status: 'refused' })
})

it('lists host-setup jobs as protected and readable while refusing their mutations and master reads', async () => {
  const f = await fixture(), path = join(f.root, 'host-setup')
  expect((await f.control.commandForWatcherRoom({ type: 'create-project', provider: 'codex', title: 'Synthetic host setup', path })).error).toBeNull()
  const project = f.control.watcherSnapshot().projects.find(item => item.path === path)!
  const target = { hostId: f.control.hostId()!, threadId: randomUUID() }
  expect((await f.control.commandForWatcherRoom({ type: 'create-thread', threadId: target.threadId, projectId: project.id,
    title: 'Synthetic setup job', modelId: f.model.id })).error).toBeNull()
  expect((await f.control.commandShell({ type: 'manual-send', threadId: target.threadId, draftId: randomUUID(),
    text: 'Synthetic host setup progress' })).error).toBeNull()
  const selection = [f.control.shell().activeProjectId, f.control.shell().activeThreadId]
  const unread = f.control.watcherSnapshot().threads.find(item => item.id === target.threadId)!.finishedUnread
  expect(await f.call('list_threads', {})).toMatchObject({ status: 'ok', rows: expect.arrayContaining([expect.objectContaining({ target, protected: true })]) })
  expect(await f.call('list_threads', { detail: 'full' })).toMatchObject({ status: 'ok', rows: expect.arrayContaining([expect.objectContaining({ target, protected: true })]) })
  expect(await f.call('read_thread', { target })).toMatchObject({ status: 'ok', messages: [{ text: 'Synthetic host setup progress' }] })
  const record = f.control.watcherRecords.copy(), commands = f.workspace.adapters.codex.commands.length
  for (const name of ['send_to_thread', 'stop_thread', 'settle_thread'] as const) {
    expect(await f.call(name, { requestId: f.requestId, retryKey: randomUUID(), target,
      ...(name === 'send_to_thread' ? { delivery: 'now', text: 'Synthetic forbidden setup instruction' } : {}) }))
      .toMatchObject({ status: 'refused', code: 'RESERVED_THREAD' })
  }
  expect(await f.call('start_thread', { ...f.start(), project: { hostId: target.hostId, projectId: project.id } }))
    .toMatchObject({ status: 'refused', code: 'RESERVED_THREAD' })
  expect(await f.call('read_thread', { target: f.service.state().current!.target })).toMatchObject({ status: 'refused', code: 'RESERVED_THREAD' })
  expect(f.control.watcherRecords.copy()).toEqual(record)
  expect(f.workspace.adapters.codex.commands).toHaveLength(commands)
  expect([f.control.shell().activeProjectId, f.control.shell().activeThreadId]).toEqual(selection)
  expect(f.control.watcherSnapshot().threads.find(item => item.id === target.threadId)!.finishedUnread).toBe(unread)
})

it('starts past the old Threads in flight limit and keeps four prompts per target without replenishing retries (#1183)', async () => {
  const f = await fixture()
  const first = await f.call('start_thread', f.start())
  expect(first.status).toBe('ok')
  // The old limit was one to eight; nothing refuses a start now, whatever is working.
  for (let more = 0; more < 8; more++) expect(await f.call('start_thread', f.start())).toMatchObject({ status: 'ok' })
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(first.target.threadId)
  for (let count = 2; count <= 4; count++) {
    const input = { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'now', text: `Synthetic follow-up ${count}` }
    expect(await f.call('send_to_thread', input)).toMatchObject({ status: 'ok', limits: { promptCount: count } })
    expect(await f.call('send_to_thread', input)).toMatchObject({ status: 'ok', limits: { promptCount: count } })
    await f.finish(first.target.threadId)
  }
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'now', text: 'Synthetic exhausted' }))
    .toMatchObject({ status: 'refused', code: 'PROMPT_LIMIT' })
})

it('says in a start’s result, and only there, once more than ten threads are working on this computer (#1183)', async () => {
  const f = await fixture()
  const working = () => countWorkingThreads(f.control.watcherSnapshot().threads)
  // Watcher's own thread is working on the user's request, and is not counted.
  expect(working()).toBe(0)
  for (let started = 1; started <= 10; started++) {
    const result = await f.call('start_thread', f.start())
    expect(result).toMatchObject({ status: 'ok' })
    expect(result).not.toHaveProperty('warning')
    expect(working()).toBe(started)
  }
  const input = f.start(), eleventh = await f.call('start_thread', input)
  expect(eleventh).toMatchObject({ status: 'ok', warning: '11 threads are working. This computer may slow down or use its battery faster.' })
  if (eleventh.status !== 'ok' || !('target' in eleventh)) throw new Error('start refused')
  expect((eleventh as unknown as { limits: object }).limits).toEqual({ promptCount: 1, promptLimit: 4 })
  // A retry reads the receipt again and says nothing of the count, even with ten others still working: its own thread
  // has finished, and counting it again would invent an eleventh.
  await f.finish(eleventh.target.threadId)
  expect(working()).toBe(10)
  const retried = await f.call('start_thread', input)
  expect(retried).toMatchObject({ status: 'ok', receipt: { operationId: (eleventh as unknown as { receipt: { operationId: string } }).receipt.operationId } })
  expect(retried).not.toHaveProperty('warning')
  // A send is not a start, and says nothing of it.
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: eleventh.target, delivery: 'now', text: 'Synthetic follow-up' }))
    .not.toHaveProperty('warning')
})

it('saves at most eight reservations, so a build from before #1183 still reads the file, and rebuilds the rest on load', async () => {
  const f = await fixture()
  for (let started = 1; started <= 11; started++) expect(await f.call('start_thread', f.start())).toMatchObject({ status: 'ok' })
  expect(f.service.startsInFlight()).toBe(11)
  expect(f.control.watcherRecords.view().reservations).toHaveLength(11)
  f.service.close(); f.control.dispose(); await f.control.closed()
  // The Watcher record schema before #1183 is this one with at most eight reservations. A record it could not read would
  // cost that build all of agents.json, and the saved record is the same in Watcher's own file.
  const older = watcherRecordSchema.refine(record => record.reservations.length <= 8)
  expect(older.safeParse(await savedWatcherRecord(f.root)).success).toBe(true)
  // This build puts back what the file left off, for the threads still working.
  const restored = f.create(), service = new WatcherService({ directory: f.root, control: restored, host: f.workspace.host, historyEnabled: () => true })
  cleanups.push(async () => { service.close(); restored.dispose(); await restored.closed() })
  await restored.start(); await restored.commandShell({ type: 'connect', provider: 'codex' }); await service.recover()
  expect(service.startsInFlight()).toBe(11)
}, 40_000)

it('rebuilds the reservations the file left off even when a saved one is pruned before Watcher recovers (#1183)', async () => {
  const f = await fixture()
  for (let started = 1; started <= 11; started++) expect(await f.call('start_thread', f.start())).toMatchObject({ status: 'ok' })
  f.service.close(); f.control.dispose(); await f.control.closed()
  const saved = { watcher: (await savedWatcherRecord<{ reservations: { target: { threadId: string } }[] }>(f.root))! }
  expect(saved.watcher.reservations).toHaveLength(8)
  // While Sotto is closed, one thread the file kept finishes: the threads observed at start prune its reservation before
  // Watcher recovers, leaving seven in the record.
  const finished = f.workspace.registry.byThread(saved.watcher.reservations[0]!.target.threadId)!
  const native = f.workspace.adapters.codex.state.threads.find(item => item.id === finished.sessionId)!
  native.status = 'idle'; native.lastTurn = { id: native.lastTurn?.id ?? randomUUID(), status: 'completed' }
  const restored = f.create(), service = new WatcherService({ directory: f.root, control: restored, host: f.workspace.host, historyEnabled: () => true })
  cleanups.push(async () => { service.close(); restored.dispose(); await restored.closed() })
  await restored.start(); await restored.commandShell({ type: 'connect', provider: 'codex' }); await service.recover()
  expect(service.startsInFlight()).toBe(10)
}, 40_000)

it('opens an unchanged busy Watcher and keeps a queued user follow-up in its original request with a new turn budget', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  expect(await f.service.open({ provider: 'codex', modelId: f.model.id })).toMatchObject({ status: 'ok' })
  const draftId = randomUUID()
  await f.control.commandShell({ type: 'queue-followup', threadId: f.id, draftId, text: 'Synthetic user continuation' })
  expect(f.service.state().requests[0]?.userFollowups).toEqual([{ draftId }])
  await f.finish(f.id)
  await vi.waitFor(() => expect(f.workspace.adapters.codex.commands.some(item => item.type === 'send' && item.text.startsWith('Synthetic user continuation'))).toBe(true))
  expect(f.service.state().requests).toHaveLength(1)
  expect(f.service.state().requests[0]).toMatchObject({ id: f.requestId, userFollowups: [{ draftId, messageId: expect.any(String) }] })
  await f.finish(first.target.threadId)
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'now', text: 'Synthetic continuation to worker' }))
    .toMatchObject({ status: 'ok', limits: { promptCount: 1 } })
})

it('refuses pending requests for all delivery modes, refuses wider permissions and never offers answers', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  const binding = f.workspace.registry.byThread(first.target.threadId)!
  const native = f.workspace.adapters.codex.state.threads.find(item => item.id === binding.sessionId)!
  native.requests = [{ id: 'synthetic-permission', kind: 'permission', text: 'Synthetic permission', options: [] }]; f.workspace.adapters.codex.emit()
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  const operations = f.control.watcherRecords.copy().operations.length
  for (const delivery of ['now', 'queue', 'steer']) expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery, text: 'Synthetic blocked' }))
    .toMatchObject({ status: 'refused', code: 'PENDING_USER_REQUEST' })
  expect(f.control.watcherRecords.copy().operations).toHaveLength(operations)
  expect(await f.call('start_thread', { ...f.start(), permission: { kind: 'runtime', mode: 'full-access' } })).toMatchObject({ status: 'refused' })
  expect(f.workspace.adapters.codex.commands.some(item => item.type === 'answer')).toBe(false)
})

it('fences a queued machine prompt before a direct user send, preserves user input and keeps the thread watched', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'queue', text: 'synthetic_machine_queued' })).toMatchObject({ status: 'ok' })
  await f.control.commandShell({ type: 'manual-send', threadId: first.target.threadId, draftId: randomUUID(), text: 'synthetic_direct_user' })
  await f.finish(first.target.threadId)
  expect(f.service.state().watchedThreads[0]).toMatchObject({ watched: true, participation: [{ state: 'participating' }] })
  // The user's prompt goes from the queue once Watcher's turn ends; Watcher sends again once the user's own turn has ended.
  await f.finish(f.id)
  await vi.waitFor(async () => { await f.finish(first.target.threadId); expect(f.service.state().watchedThreads[0]!.paused).toBe(false) })
  await f.control.commandShell({ type: 'manual-send', threadId: f.id, draftId: randomUUID(), text: 'Synthetic new request' })
  const nextRequest = f.service.state().requests.at(-1)!.id
  expect(await f.call('send_to_thread', { requestId: nextRequest, retryKey: randomUUID(), target: first.target, delivery: 'queue', text: 'synthetic_after_user' })).toMatchObject({ status: 'ok' })
  expect(f.workspace.adapters.codex.commands.some(item => item.type === 'send' && item.text === 'synthetic_machine_queued')).toBe(false)
  expect(f.control.shell().followups?.some(item => item.text === 'synthetic_direct_user') || f.workspace.adapters.codex.commands.some(item => item.type === 'send' && item.text === 'synthetic_direct_user')).toBe(true)
})

it('rechecks takeover after the read before send without dispatching the machine text', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(first.target.threadId)
  const entered = deferred<void>(), release = deferred<void>(), original = f.workspace.host.refreshThread.bind(f.workspace.host)
  const spy = vi.spyOn(f.workspace.host, 'refreshThread').mockImplementation(async (id, purpose) => {
    if (id === first.target.threadId && purpose?.beforeSend) { entered.resolve(); await release.promise }
    return original(id, purpose)
  })
  const machine = f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'now', text: 'synthetic_racing_machine' })
  await entered.promise
  const user = f.control.commandShell({ type: 'manual-send', threadId: first.target.threadId, draftId: randomUUID(), text: 'synthetic_racing_user' })
  release.resolve(); await machine; await user; spy.mockRestore()
  expect(f.workspace.adapters.codex.commands.some(item => item.type === 'send' && item.text === 'synthetic_racing_machine')).toBe(false)
  expect(f.service.state().watchedThreads[0]).toMatchObject({ watched: true, participation: [{ state: 'participating' }] })
})

it('writes no Watcher drafts, machine queues or worker message words with history off', async () => {
  const f = await fixture(false), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'queue', text: 'synthetic_queue_secret_54badd' })
  await f.control.commandShell({ type: 'compose', threadId: f.id, text: 'synthetic_watcher_draft_secret_23bc7a' })
  await f.control.privacyChanged()
  const inspect = async (folder: string): Promise<void> => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const file = join(folder, entry.name)
      if (entry.isDirectory()) await inspect(file)
      else {
        const bytes = await readFile(file)
        for (const text of ['synthetic_worker_secret_64bd92', 'synthetic_queue_secret_54badd', 'synthetic_watcher_draft_secret_23bc7a', 'Synthetic Watcher user request']) expect(bytes.includes(Buffer.from(text))).toBe(false)
      }
    }
  }
  await inspect(f.root)
  expect((await savedWatcherRecord<{ operations: unknown[] }>(f.root))!.operations.length).toBe(2)
})

it('requires a main preview for Stop all, stops only started participants and refuses stale confirmations', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  const preview = f.service.prepareStopAll()
  expect(preview).toMatchObject({ status: 'ok', targets: [first.target] })
  if (preview.status !== 'ok') throw new Error('preview refused')
  const result = await f.service.stopAll(preview.confirmationId)
  expect(result).toMatchObject({ status: 'ok' })
  expect(f.workspace.adapters.codex.commands.filter(item => item.type === 'interrupt')).toHaveLength(1)
  expect(await f.service.stopAll(preview.confirmationId)).toMatchObject({ status: 'refused', code: 'TARGET_CHANGED' })
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'queue', text: 'Synthetic stopped request' })).toMatchObject({ status: 'refused', code: 'REQUEST_NOT_ACTIVE' })
})

it('refuses Stop all preview and confirmation after closing without coordinator effects', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  const preview = f.service.prepareStopAll()
  if (preview.status !== 'ok') throw new Error('preview refused')
  f.service.close()
  const record = f.control.watcherRecords.copy(), commands = f.workspace.adapters.codex.commands.length
  const update = vi.spyOn(f.control.watcherRecords, 'update'), cancel = vi.spyOn(f.control, 'cancelWatcherQueue'), command = vi.spyOn(f.control, 'commandFromWatcher')
  const latePreview = f.service.prepareStopAll()
  const result = await f.service.stopAll(latePreview.status === 'ok' ? latePreview.confirmationId : preview.confirmationId)
  expect(result).toMatchObject({ status: 'refused', code: 'NOT_CURRENT_WATCHER' })
  expect(latePreview).toMatchObject({ status: 'refused', code: 'NOT_CURRENT_WATCHER' })
  expect(f.control.watcherRecords.copy()).toEqual(record)
  expect(f.workspace.adapters.codex.commands).toHaveLength(commands)
  expect(update).not.toHaveBeenCalled()
  expect(cancel).not.toHaveBeenCalled()
  expect(command).not.toHaveBeenCalled()
  update.mockRestore(); cancel.mockRestore(); command.mockRestore()
})

it.each(['expiry', 'capacity'])('prunes unsubmitted Stop all previews by %s and keeps the newest confirmation usable', async reason => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  const oldest = f.service.prepareStopAll()
  if (oldest.status !== 'ok') throw new Error('preview refused')
  // Retained previews are a memory budget; expiry alone is otherwise invisible until an ID is submitted.
  const retained = (f.service as unknown as { confirmations: ReadonlyMap<string, unknown> }).confirmations
  const clock = reason === 'expiry' ? vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001) : undefined
  try {
    let latest = oldest
    for (let count = 0; count < (reason === 'expiry' ? 1 : 16); count++) {
      const preview = f.service.prepareStopAll()
      if (preview.status !== 'ok') throw new Error('preview refused')
      latest = preview
    }
    expect(retained.has(oldest.confirmationId)).toBe(false)
    expect(retained.size).toBe(reason === 'expiry' ? 1 : 16)
    const record = f.control.watcherRecords.copy()
    expect(await f.service.stopAll(oldest.confirmationId)).toMatchObject({ status: 'refused', code: 'TARGET_CHANGED' })
    expect(f.control.watcherRecords.copy()).toEqual(record)
    expect(f.workspace.adapters.codex.commands.filter(item => item.type === 'interrupt')).toHaveLength(0)
    expect(await f.service.stopAll(latest.confirmationId)).toMatchObject({ status: 'ok', results: [{ target: first.target, status: 'stopped' }] })
    expect(f.workspace.adapters.codex.commands.filter(item => item.type === 'interrupt')).toHaveLength(1)
  } finally { clock?.mockRestore() }
})

it('keeps Stop all confirmation valid when a previewed worker receives another Watcher prompt', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(first.target.threadId)
  const selection = [f.control.shell().activeProjectId, f.control.shell().activeThreadId]
  const preview = f.service.prepareStopAll()
  if (preview.status !== 'ok') throw new Error('preview refused')
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target,
    delivery: 'now', text: 'Synthetic follow-up during confirmation' })).toMatchObject({ status: 'ok', limits: { promptCount: 2 } })
  expect(await f.service.stopAll(preview.confirmationId)).toMatchObject({ status: 'ok', results: [{ target: first.target, status: 'stopped' }] })
  expect(f.workspace.adapters.codex.commands.filter(item => item.type === 'interrupt')).toHaveLength(1)
  expect([f.control.shell().activeProjectId, f.control.shell().activeThreadId]).toEqual(selection)
})

it('refuses a Stop all preview when its eligible ownership changes without stopping an unshown worker', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  const preview = f.service.prepareStopAll()
  if (preview.status !== 'ok') throw new Error('preview refused')
  expect(preview.targets).toEqual([first.target])
  expect(await f.call('start_thread', f.start())).toMatchObject({ status: 'ok' })
  const record = f.control.watcherRecords.copy()
  expect(await f.service.stopAll(preview.confirmationId)).toMatchObject({ status: 'refused', code: 'TARGET_CHANGED' })
  expect(f.control.watcherRecords.copy()).toEqual(record)
  expect(f.workspace.adapters.codex.commands.filter(item => item.type === 'interrupt')).toHaveLength(0)
})

it('refuses Stop all after the user sends to a previewed worker without changing its saved record', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  const preview = f.service.prepareStopAll()
  if (preview.status !== 'ok') throw new Error('preview refused')
  await f.control.commandShell({ type: 'manual-send', threadId: first.target.threadId, draftId: randomUUID(), text: 'Synthetic user takeover' })
  const record = f.control.watcherRecords.copy()
  expect(await f.service.stopAll(preview.confirmationId)).toMatchObject({ status: 'refused', code: 'TARGET_CHANGED' })
  expect(f.control.watcherRecords.copy()).toEqual(record)
  expect(f.workspace.adapters.codex.commands.filter(item => item.type === 'interrupt')).toHaveLength(0)
})

it('keeps an existing-thread acknowledgement uncertain without consuming start capacity or resending on a retry', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(first.target.threadId)
  const original = f.workspace.adapters.codex.execute.bind(f.workspace.adapters.codex)
  let written: Parameters<typeof original>[0] | undefined
  const spy = vi.spyOn(f.workspace.adapters.codex, 'execute').mockImplementation(async command => {
    if (command.type === 'send' && command.text === 'synthetic_lost_ack') { written = command; return { accepted: false, uncertain: true } }
    return original(command)
  })
  const input = { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'now', text: 'synthetic_lost_ack' }
  const result = await f.call('send_to_thread', input)
  expect(result).toMatchObject({ status: 'ok', receipt: { deliveryState: 'uncertain' } })
  expect(f.service.startsInFlight()).toBe(0)
  expect((await savedWatcherRecord<{ operations: { deliveryState: string }[] }>(f.root))!.operations.at(-1)!.deliveryState).toBe('uncertain')
  const count = spy.mock.calls.length
  expect(await f.call('send_to_thread', input)).toEqual(result)
  expect(spy.mock.calls).toHaveLength(count)
  expect(written).toBeDefined()
  await original(written!)
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(await f.call('send_to_thread', input)).toMatchObject({ status: 'ok', receipt: { deliveryState: 'accepted' } })
})

it('refuses a request appearing during the read without consuming new-thread start capacity', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(first.target.threadId)
  const original = f.workspace.host.refreshThread.bind(f.workspace.host)
  const spy = vi.spyOn(f.workspace.host, 'refreshThread').mockImplementation(async (id, purpose) => {
    if (id === first.target.threadId && purpose?.beforeSend) {
      const binding = f.workspace.registry.byThread(id)!
      f.workspace.adapters.codex.state.threads.find(thread => thread.id === binding.sessionId)!.requests = [
        { id: 'synthetic-race-question', kind: 'question', text: 'Synthetic question', options: [] },
      ]
      f.workspace.adapters.codex.emit()
    }
    return original(id, purpose)
  })
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'now', text: 'synthetic_request_race' }))
    .toMatchObject({ status: 'refused', code: 'PENDING_USER_REQUEST' })
  spy.mockRestore()
  expect(f.workspace.adapters.codex.commands.some(item => item.type === 'send' && item.text === 'synthetic_request_race')).toBe(false)
  expect(f.service.startsInFlight()).toBe(0)
})

it('fences an admitted send still waiting on a read before targeted Stop, and admits the next one at once', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(first.target.threadId)
  const entered = deferred(), released = deferred(), read = f.workspace.host.refreshThread.bind(f.workspace.host)
  vi.spyOn(f.workspace.host, 'refreshThread').mockImplementation(async (id, purpose) => {
    if (id === first.target.threadId && purpose?.beforeSend) { entered.resolve(); await released.promise }
    return read(id, purpose)
  })
  const machine = f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'now', text: 'Synthetic stopped preparation' })
  try {
    await entered.promise
    expect(await f.call('stop_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target })).toMatchObject({ status: 'ok' })
    released.resolve()
    expect(await machine).toMatchObject({ status: 'refused', code: 'REQUEST_NOT_ACTIVE' })
    expect(f.workspace.adapters.codex.commands.some(item => item.type === 'send' && item.text === 'Synthetic stopped preparation')).toBe(false)
    // Watcher's own Stop voids what it prepared before, not what it sends after (November 29, 2026).
    expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'queue', text: 'Synthetic stopped replenishment' }))
      .toMatchObject({ status: 'ok' })
  } finally { released.resolve(); await machine }
})

it('reports the original reserved creation receipt after process loss before the target exists', async () => {
  const f = await fixture(), input = f.start(), target = { hostId: f.control.hostId()!, threadId: randomUUID() }, operationId = randomUUID(), time = new Date().toISOString()
  await f.control.watcherRecords.update(record => {
    record.requests.find(item => item.id === f.requestId)!.participants.push({ requestId: f.requestId, target, startedBy: 'watcher', generation: 0, state: 'participating', promptCount: 1 })
    record.operations.push({ id: operationId, requestId: f.requestId, retryKey: input.retryKey,
      digest: createHash('sha256').update(JSON.stringify(['start_thread', watcherToolSchemas.start_thread.input.parse(input)])).digest('hex'), target, action: 'start', generation: 0,
      delivery: 'now', deliveryState: 'queued', createdAt: time, updatedAt: time, receiptId: randomUUID(), cardId: randomUUID(),
      creationReceiptId: randomUUID(), firstPromptReceiptId: randomUUID(), draftId: randomUUID(), messageId: randomUUID(), anchorMessageId: record.requests[0]!.rootUserMessageId })
    record.reservations.push({ target, requestId: f.requestId, operationId, generation: 0, reason: 'creation' })
  })
  const before = f.workspace.adapters.codex.commands.length
  expect(await f.call('start_thread', input)).toMatchObject({ status: 'refused', code: 'DELIVERY_UNCERTAIN', receipt: { operationId, target, deliveryState: 'queued' } })
  expect(f.workspace.adapters.codex.commands).toHaveLength(before)
  expect(f.service.startsInFlight()).toBe(1)
})

it('serves structured MCP results and object-typed outputSchemas through a thread-bound loopback token and revokes it', async () => {
  const f = await fixture(), server = await f.tools.mcpServer(f.id)
  const headers = { 'Content-Type': 'application/json', Authorization: server!.headers[0]!.value }
  const listedResponse = await fetch(server!.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list' }) })
  const listed = await listedResponse.json() as { result: { tools: { name: string; inputSchema: { type?: string }; outputSchema?: { type?: string } }[] } }
  expect(listed.result.tools.length).toBeGreaterThan(0)
  for (const tool of listed.result.tools) {
    expect(tool.inputSchema.type, `${tool.name}.inputSchema`).toBe('object')
    expect(tool.outputSchema?.type, `${tool.name}.outputSchema`).toBe('object')
  }
  const response = await fetch(server!.url, { method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_projects', arguments: {} } }) })
  const frame = await response.json() as { result: { structuredContent: unknown } }
  expect(watcherToolSchemas.list_projects.output.parse(frame.result.structuredContent).status).toBe('ok')
  const refusedResponse = await fetch(server!.url, { method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_thread', arguments: { target: { hostId: f.control.hostId()!, threadId: randomUUID() } } } }) })
  const refusedFrame = await refusedResponse.json() as { result: { isError?: boolean; structuredContent: unknown } }
  expect(refusedFrame.result.isError).toBe(true)
  expect(watcherToolSchemas.read_thread.output.parse(refusedFrame.result.structuredContent).status).toBe('refused')
  f.tools.revoke(f.id)
  expect((await fetch(server!.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) })).status).toBe(401)
})


it('delivers a continuation queued before a stop under a request of its own, which may start threads (#1184)', async () => {
  const f = await fixture(), started = await f.call('start_thread', f.start())
  expect(started.status).toBe('ok')
  expect((await f.control.commandShell({ type: 'queue-followup', threadId: f.id, draftId: randomUUID(), text: 'Synthetic stopped continuation' })).error).toBeNull()
  const draftId = f.control.shell().followups!.find(item => item.threadId === f.id)!.draftId
  expect(f.service.state().requests[0]).toMatchObject({ id: f.requestId, userFollowups: [{ draftId }] })
  const preview = f.service.prepareStopAll()
  if (preview.status !== 'ok') throw new Error('preview refused')
  expect(await f.service.stopAll(preview.confirmationId)).toMatchObject({ status: 'ok' })
  await f.finish(f.id)
  await vi.waitFor(() => expect(f.workspace.adapters.codex.commands.some(item => item.type === 'send' && item.text.startsWith('Synthetic stopped continuation'))).toBe(true))
  // The stopped request stays stopped, and keeps nothing of the instruction; the instruction's own request is active.
  const stopped = f.service.state().requests.find(item => item.id === f.requestId), fresh = f.service.state().requests.find(item => item.id !== f.requestId)
  expect(f.service.state().requests).toHaveLength(2)
  expect(stopped).toMatchObject({ id: f.requestId, state: 'stopped', userFollowups: [] })
  expect(fresh).toMatchObject({ state: 'active', userFollowups: [{ draftId, messageId: expect.any(String) }] })
  expect(fresh!.rootUserMessageId).toBe(fresh!.userFollowups![0]!.messageId)
  const sent = f.workspace.adapters.codex.commands.find(item => item.type === 'send' && item.text.startsWith('Synthetic stopped continuation'))
  expect(sent).toMatchObject({ watcherRequestNote: expect.stringContaining(fresh!.id) })
  expect(await f.call('start_thread', f.start())).toMatchObject({ status: 'refused', code: 'REQUEST_NOT_ACTIVE' })
  expect(await f.call('start_thread', { ...f.start(), requestId: fresh!.id })).toMatchObject({ status: 'ok' })
})

it('delivers a continuation under its own request when the request it was queued for closed while it waited (#1184)', async () => {
  const f = await fixture()
  expect((await f.control.commandShell({ type: 'queue-followup', threadId: f.id, draftId: randomUUID(), text: 'Synthetic continuation of a closed request' })).error).toBeNull()
  await f.control.watcherRecords.update(record => { const request = record.requests.find(item => item.id === f.requestId)!; request.state = 'closed'; request.closedAt = new Date().toISOString() })
  await f.finish(f.id)
  await vi.waitFor(() => expect(f.workspace.adapters.codex.commands.some(item => item.type === 'send' && item.text.startsWith('Synthetic continuation of a closed request'))).toBe(true))
  const fresh = f.service.state().requests.find(item => item.id !== f.requestId)!
  expect(fresh).toMatchObject({ state: 'active' })
  expect(await f.call('start_thread', { ...f.start(), requestId: fresh.id })).toMatchObject({ status: 'ok' })
})

it('gives a continuation whose tries never reached the provider a request of its own, rooted in the message that went, after a Stop (#1184)', async () => {
  const f = await fixture(), text = 'Synthetic refused continuation'
  const codex = f.workspace.adapters.codex, execute = codex.execute.bind(codex)
  let refusals = 1
  vi.spyOn(codex, 'execute').mockImplementation(async command => command.type === 'send' && command.text.startsWith(text) && refusals-- > 0
    ? { accepted: false, error: 'Synthetic definite refusal.' } : execute(command))
  const failed = () => f.control.shell().followups!.find(item => item.text === text)?.status
  expect((await f.control.commandShell({ type: 'queue-followup', threadId: f.id, draftId: randomUUID(), text })).error).toBeNull()
  await f.finish(f.id)
  await vi.waitFor(() => expect(failed()).toBe('failed'), { timeout: 30_000 })
  // The user stops Watcher while the message waits for review: its request is over.
  expect((await f.control.commandShell({ type: 'interrupt', threadId: f.id })).error).toBeNull()
  expect(f.service.state().requests.find(item => item.id === f.requestId)?.state).toBe('stopped')
  // Resumed, the message starts a request of its own; that delivery is refused too, and the request goes with it.
  refusals = 1
  expect((await f.control.commandShell({ type: 'resume-followups', threadId: f.id })).error).toBeNull()
  await vi.waitFor(() => expect(failed()).toBe('failed'), { timeout: 30_000 })
  expect(f.service.state().requests.filter(item => item.id !== f.requestId)).toEqual([])
  expect((await f.control.commandShell({ type: 'resume-followups', threadId: f.id })).error).toBeNull()
  await vi.waitFor(() => expect(codex.commands.filter(command => command.type === 'send' && command.text.startsWith(text))).toHaveLength(1), { timeout: 30_000 })
  const sent = codex.commands.find(command => command.type === 'send' && command.text.startsWith(text))
  if (sent?.type !== 'send') throw new Error('The message was not sent')
  const fresh = f.service.state().requests.filter(item => item.id !== f.requestId)
  expect(fresh).toHaveLength(1)
  expect(fresh[0]).toMatchObject({ state: 'active', rootUserMessageId: sent.messageId })
  expect(sent).toMatchObject({ watcherRequestNote: expect.stringContaining(fresh[0]!.id) })
  expect(await f.call('start_thread', { ...f.start(), requestId: fresh[0]!.id })).toMatchObject({ status: 'ok' })
})

it('queues the next message under the request a resumed one started, though it sits before the stopped request (#1184)', async () => {
  const f = await fixture(), first = 'Synthetic continuation after a stop', second = 'Synthetic message while the new request works'
  expect((await f.call('start_thread', f.start())).status).toBe('ok')
  expect((await f.control.commandShell({ type: 'queue-followup', threadId: f.id, draftId: randomUUID(), text: first })).error).toBeNull()
  const preview = f.service.prepareStopAll()
  if (preview.status !== 'ok') throw new Error('preview refused')
  expect(await f.service.stopAll(preview.confirmationId)).toMatchObject({ status: 'ok' })
  await f.finish(f.id)
  await vi.waitFor(() => expect(f.workspace.adapters.codex.commands.some(item => item.type === 'send' && item.text.startsWith(first))).toBe(true))
  const fresh = f.service.state().requests.find(item => item.id !== f.requestId)!
  // It took the stopped request's place among takeovers, so it comes first in the record.
  const ids = f.service.state().requests.map(item => item.id)
  expect(ids.indexOf(fresh.id)).toBeLessThan(ids.indexOf(f.requestId))
  expect(await f.call('start_thread', { ...f.start(), requestId: fresh.id })).toMatchObject({ status: 'ok' })
  // While Watcher answers it, the user queues another message: it continues the newer request, not the stopped one.
  const draftId = randomUUID()
  expect((await f.control.commandShell({ type: 'queue-followup', threadId: f.id, draftId, text: second })).error).toBeNull()
  expect(f.service.state().requests.find(item => item.id === fresh.id)!.userFollowups).toContainEqual(expect.objectContaining({ draftId }))
  expect(f.service.state().requests.find(item => item.id === f.requestId)!.userFollowups ?? []).not.toContainEqual(expect.objectContaining({ draftId }))
  await f.finish(f.id)
  await vi.waitFor(() => expect(f.workspace.adapters.codex.commands.some(item => item.type === 'send' && item.text.startsWith(second))).toBe(true))
  const sent = f.workspace.adapters.codex.commands.find(item => item.type === 'send' && item.text.startsWith(second))
  expect(sent).toMatchObject({ watcherRequestNote: expect.stringContaining(fresh.id) })
  expect(f.service.state().requests).toHaveLength(2)
})

it('gives a continuation an older build left holding its refused message a request of its own after a Stop (#1184)', async () => {
  const f = await fixture(), text = 'Synthetic continuation an older build refused'
  const codex = f.workspace.adapters.codex, execute = codex.execute.bind(codex)
  let refusals = 1
  vi.spyOn(codex, 'execute').mockImplementation(async command => command.type === 'send' && command.text.startsWith(text) && refusals-- > 0
    ? { accepted: false, error: 'Synthetic definite refusal.' } : execute(command))
  const draftId = randomUUID()
  expect((await f.control.commandShell({ type: 'queue-followup', threadId: f.id, draftId, text })).error).toBeNull()
  await f.finish(f.id)
  await vi.waitFor(() => expect(f.control.shell().followups!.find(item => item.text === text)?.status).toBe('failed'), { timeout: 30_000 })
  // A build from before #1184 kept the refused message on the continuation; this one clears it, so it is put back.
  const refused = randomUUID()
  await f.control.watcherRecords.update(record => { record.requests.find(item => item.id === f.requestId)!.userFollowups!.find(item => item.draftId === draftId)!.messageId = refused })
  expect((await f.control.commandShell({ type: 'interrupt', threadId: f.id })).error).toBeNull()
  expect(f.service.state().requests.find(item => item.id === f.requestId)?.state).toBe('stopped')
  expect((await f.control.commandShell({ type: 'resume-followups', threadId: f.id })).error).toBeNull()
  await vi.waitFor(() => expect(codex.commands.some(command => command.type === 'send' && command.text.startsWith(text))).toBe(true), { timeout: 30_000 })
  const sent = codex.commands.find(command => command.type === 'send' && command.text.startsWith(text))
  if (sent?.type !== 'send') throw new Error('The message was not sent')
  expect(sent.messageId).not.toBe(refused)
  const fresh = f.service.state().requests.find(item => item.rootUserMessageId === sent.messageId)!
  expect(fresh).toMatchObject({ state: 'active' })
  expect(fresh.id).not.toBe(f.requestId)
  expect(sent).toMatchObject({ watcherRequestNote: expect.stringContaining(fresh.id) })
  expect(f.service.state().requests.find(item => item.id === f.requestId)!.userFollowups ?? []).not.toContainEqual(expect.objectContaining({ draftId }))
})

it('keeps a refused delivery’s request that a takeover took as its boundary meanwhile, so later requests are not fenced (#1184)', async () => {
  const f = await fixture(), text = 'Synthetic refused after a takeover'
  const codex = f.workspace.adapters.codex, execute = codex.execute.bind(codex)
  vi.spyOn(codex, 'execute').mockImplementation(async command => {
    if (command.type !== 'send' || !command.text.startsWith(text)) return execute(command)
    // While the send is on its way, a takeover of a watched thread records the newest request as its boundary.
    const newest = f.control.watcherRecords.copy().requests.find(item => item.rootUserMessageId === command.messageId)!.id
    await f.control.watcherRecords.update(record => { record.localTakeovers = [...record.localTakeovers ?? [], { target: { hostId: f.control.hostId()!, threadId: randomUUID() }, at: new Date().toISOString(), lastRequestId: newest }] })
    return { accepted: false, error: 'Synthetic definite refusal.' }
  })
  await f.control.watcherRecords.update(record => { const request = record.requests.find(item => item.id === f.requestId)!; request.state = 'stopped'; request.closedAt = new Date().toISOString() })
  expect((await f.control.commandShell({ type: 'queue-followup', threadId: f.id, draftId: randomUUID(), text })).error).toBeNull()
  await f.finish(f.id)
  await vi.waitFor(() => expect(f.control.shell().followups!.find(item => item.text === text)?.status).toBe('failed'), { timeout: 30_000 })
  const anchored = f.control.watcherRecords.copy().localTakeovers!.at(-1)!.lastRequestId
  expect(anchored).not.toBe(f.requestId)
  expect(f.control.watcherRecords.copy().requests.some(item => item.id === anchored)).toBe(true)
})

it('keeps a continuation delivered while its request is active on that request', async () => {
  const f = await fixture()
  expect((await f.control.commandShell({ type: 'queue-followup', threadId: f.id, draftId: randomUUID(), text: 'Synthetic live continuation' })).error).toBeNull()
  await f.finish(f.id)
  await vi.waitFor(() => expect(f.workspace.adapters.codex.commands.some(item => item.type === 'send' && item.text.startsWith('Synthetic live continuation'))).toBe(true))
  expect(f.service.state().requests).toHaveLength(1)
  expect(f.service.state().requests[0]).toMatchObject({ id: f.requestId, state: 'active', userFollowups: [{ messageId: expect.any(String) }] })
})

it('retains an uncertain existing delivery through takeover while admitting an unrelated new start', async () => {
  const f = await fixture()
  const first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(first.target.threadId)
  const original = f.workspace.adapters.codex.execute.bind(f.workspace.adapters.codex)
  let written: Parameters<typeof original>[0] | undefined
  vi.spyOn(f.workspace.adapters.codex, 'execute').mockImplementation(async command => {
    if (command.type === 'send' && command.text === 'Synthetic unknown delivery') { written = command; return { accepted: false, uncertain: true } }
    return original(command)
  })
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'now', text: 'Synthetic unknown delivery' }))
    .toMatchObject({ status: 'ok', receipt: { deliveryState: 'uncertain' } })
  await f.control.commandShell({ type: 'queue-followup', threadId: first.target.threadId, draftId: randomUUID(), text: 'Synthetic takeover continuation' })
  expect(f.service.state().watchedThreads[0]).toMatchObject({ watched: true, paused: true, participation: [{ state: 'participating' }] })
  expect(f.service.startsInFlight()).toBe(0)
  expect(await f.call('start_thread', f.start())).toMatchObject({ status: 'ok' })
  await original(written!)
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(f.service.startsInFlight()).toBe(1)
})

it('releases a definitively failed creation reservation and refunds its pre-writer prompt', async () => {
  const f = await fixture()
  expect(await f.call('start_thread', { ...f.start(), workingCopy: { kind: 'new-worktree' } })).toMatchObject({ status: 'refused', code: 'WORKING_COPY_CHANGED' })
  expect(f.service.startsInFlight()).toBe(0)
  expect(f.service.state().requests[0]!.participants[0]!.promptCount).toBe(0)
  expect(f.service.state().receipts[0]!.deliveryState).toBe('failed')
  expect(await f.call('start_thread', f.start())).toMatchObject({ status: 'ok' })
})

it('detects a Sotto user instruction sent while the Watcher service was dormant', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(first.target.threadId)
  expect(f.control.watcherRecords.copy().requests[0]!.participants[0]!.lastUserMessageId).toBeDefined()
  const baseline = f.control.watcherRecords.copy().requests[0]!.participants[0]!.lastUserMessageId
  f.service.close()
  expect((await f.control.commandShell({ type: 'manual-send', threadId: first.target.threadId, draftId: randomUUID(), text: 'Synthetic stable-session user instruction' })).error).toBeNull()
  const binding = f.workspace.registry.byThread(first.target.threadId)!
  const native = f.workspace.adapters.codex.state.threads.find(item => item.id === binding.sessionId)!
  native.lastUserMessageId = native.messages.findLast(item => item.role === 'user')!.id
  f.workspace.adapters.codex.emit()
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(f.control.watcherSnapshot().threads.find(item => item.id === first.target.threadId)!.lastUserMessageId).not.toBe(baseline)
  const recovered = new WatcherService({ ordinaryBatch: SHORT_BATCH, directory: f.root, host: f.workspace.host, control: f.control, historyEnabled: () => true })
  cleanups.push(async () => { recovered.close() })
  await recovered.recover()
  expect(recovered.state().recoveryNotice).toBeNull()
  // The instruction fences what Watcher had prepared, and the thread stays watched.
  expect(f.control.watcherRecords.copy().watches![0]!.generation).toBeGreaterThan(0)
  expect(recovered.state().watchedThreads[0]).toMatchObject({ watched: true, participation: [{ state: 'participating' }] })
})

it('refuses reads and new instructions during provider replacement before changing identity', async () => {
  const f = await fixture(); await f.finish(f.id)
  await f.control.commandShell({ type: 'connect', provider: 'claude' })
  const model = f.control.watcherSnapshot().models.find(item => item.providerId === 'claude' && item.ready)!
  const entered = deferred(), released = deferred(), original = f.control.commandForWatcherRoom.bind(f.control)
  vi.spyOn(f.control, 'commandForWatcherRoom').mockImplementation(async command => {
    if (command.type === 'create-project' && command.provider === 'claude') { entered.resolve(); await released.promise }
    return original(command)
  })
  const opening = f.service.open({ provider: 'claude', modelId: model.id })
  try {
    await entered.promise
    expect(await f.call('list_threads', {})).toMatchObject({ status: 'refused', code: 'THREAD_BUSY' })
    expect((await f.control.commandShell({ type: 'manual-send', threadId: f.id, draftId: randomUUID(), text: 'Synthetic instruction during replacement' })).error).toContain('provider change')
    expect(f.service.state().current!.target.threadId).toBe(f.id)
  } finally { released.resolve() }
  expect(await opening).toMatchObject({ status: 'ok' })
  expect(f.service.state().current!.target.threadId).not.toBe(f.id)
})

it('fences remove-followup and branch controls as user reconfiguration', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  const generation = (threadId: string) => f.control.watcherRecords.copy().watches!.find(watch => watch.target.threadId === threadId)!.generation
  const before = generation(first.target.threadId)
  f.service.userCommand({ type: 'remove-followup', threadId: first.target.threadId, itemId: randomUUID() }, first.target.threadId, false)
  expect(generation(first.target.threadId)).toBeGreaterThan(before)
  expect(f.service.state().watchedThreads[0]).toMatchObject({ watched: true, participation: [{ state: 'participating' }] })
  const other = await f.call('start_thread', f.start())
  if (other.status !== 'ok' || !('target' in other)) throw new Error('start refused')
  const otherBefore = generation(other.target.threadId)
  f.service.userCommand({ type: 'git-switch-branch', threadId: other.target.threadId, ref: 'synthetic-branch' }, other.target.threadId, false)
  expect(generation(other.target.threadId)).toBeGreaterThan(otherBefore)
})

// Watcher's own Stop is a plain interrupt (Zach, November 29, 2026): it no longer holds the thread's queue for the user's
// review as Watcher's. What the user had queued waits only as after any interrupted turn, and Resume queue sends it.
it('pauses the user\'s queue after Watcher\'s own Stop only as any interrupted turn does, not as Watcher\'s hold', async () => {
  const f = await fixture()
  await f.control.commandShell({ type: 'create-thread', projectId: f.project.id, title: 'Synthetic user worker', modelId: f.model.id })
  const threadId = f.control.shell().activeThreadId!
  await f.control.commandShell({ type: 'manual-send', threadId, draftId: randomUUID(), text: 'Synthetic user work' })
  await f.control.commandShell({ type: 'queue-followup', threadId, draftId: randomUUID(), text: 'Synthetic preexisting user queue' })
  expect(f.control.shell().followups!.filter(item => item.threadId === threadId)).toHaveLength(1)
  expect(await f.call('stop_thread', { requestId: f.requestId, retryKey: randomUUID(), target: { hostId: f.control.hostId()!, threadId } })).toMatchObject({ status: 'ok' })
  expect(f.service.preserveUserQueue(threadId)).toBe(false)
  await f.finish(threadId)
  const queued = () => f.control.shell().followups!.filter(item => item.threadId === threadId)
  await vi.waitFor(() => expect(queued()).toEqual([expect.objectContaining({ status: 'paused', text: 'Synthetic preexisting user queue' })]))
  expect(queued()[0]).not.toHaveProperty('pausedBy')
  expect(queued()[0]!.error).not.toContain('Watcher stopped this thread')
  expect((await f.control.commandShell({ type: 'resume-followups', threadId })).error).toBeNull()
  await vi.waitFor(() => expect(f.workspace.adapters.codex.commands.some(item => item.type === 'send' && item.text === 'Synthetic preexisting user queue')).toBe(true))
})


it('automatically sends an ordinary user queue on completion while Watcher has never participated', async () => {
  const f = await fixture()
  await f.control.commandShell({ type: 'create-thread', projectId: f.project.id, title: 'Synthetic ordinary worker', modelId: f.model.id })
  const threadId = f.control.shell().activeThreadId!
  await f.control.commandShell({ type: 'manual-send', threadId, draftId: randomUUID(), text: 'Synthetic ordinary work' })
  await f.control.commandShell({ type: 'queue-followup', threadId, draftId: randomUUID(), text: 'Synthetic ordinary queued prompt' })
  expect(f.service.preserveUserQueue(threadId)).toBe(false)
  await f.finish(threadId)
  await vi.waitFor(() => expect(f.workspace.adapters.codex.commands.filter(item => item.type === 'send' && item.text === 'Synthetic ordinary queued prompt')).toHaveLength(1))
})

it('refuses an explicit user Queue before the first actual Watcher Send', async () => {
  const f = await fixture(); await f.finish(f.id)
  await f.control.watcherRecords.update(record => { record.requests = [] })
  expect((await f.control.commandShell({ type: 'queue-followup', threadId: f.id, draftId: randomUUID(), text: 'Synthetic unscoped continuation' })).error).toContain('Send an instruction')
  expect(f.service.state().requests).toEqual([])
  expect(f.control.shell().followups).toEqual([])
})


it('leaves user queues untouched when a machine Stop loses its guard before interrupt', async () => {
  const f = await fixture()
  await f.control.commandShell({ type: 'create-thread', projectId: f.project.id, title: 'Synthetic user worker', modelId: f.model.id })
  const threadId = f.control.shell().activeThreadId!
  await f.control.commandShell({ type: 'manual-send', threadId, draftId: randomUUID(), text: 'Synthetic user work' })
  await f.control.commandShell({ type: 'queue-followup', threadId, draftId: randomUUID(), text: 'Synthetic guarded user queue' })
  const queued = f.control.shell().followups!.filter(item => item.threadId === threadId)
  const interrupts = f.workspace.adapters.codex.commands.filter(item => item.type === 'interrupt').length
  let checks = 0
  const stopped = await f.control.commandFromWatcher({ type: 'interrupt', threadId }, { guard: () => { if (++checks >= 3) throw new Error('Synthetic takeover fence') } })
  expect(stopped.error).toBe('Synthetic takeover fence')
  expect(f.control.shell().followups!.filter(item => item.threadId === threadId)).toEqual(queued)
  expect(f.workspace.adapters.codex.commands.filter(item => item.type === 'interrupt')).toHaveLength(interrupts)
})


it('replaces the master provider while a worker it started still works, and keeps its slot until it finishes (#1325)', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(f.id)
  await f.control.commandShell({ type: 'connect', provider: 'claude' })
  const model = f.control.watcherSnapshot().models.find(item => item.providerId === 'claude' && item.ready)!
  expect(f.service.startsInFlight()).toBe(1)
  expect(await f.service.open({ provider: 'claude', modelId: model.id })).toMatchObject({ status: 'ok', state: { current: { provider: 'claude' } } })
  expect(f.service.state().current!.target.threadId).not.toBe(f.id)
  expect(f.service.state().history.at(-1)!.target.threadId).toBe(f.id)
  // The worker belongs to the record, not the conversation: its slot is held until it finishes, then freed.
  expect(f.service.startsInFlight()).toBe(1)
  await f.finish(first.target.threadId)
  expect(f.service.startsInFlight()).toBe(0)
})

it('changes Watcher’s model with its send queued for a working thread, and a provider change hands that send to the new Watcher (#1325, #1735)', async () => {
  const f = await fixture()
  f.workspace.adapters.codex.state.models.push({ ...f.workspace.adapters.codex.state.models[0]!, id: 'fake:other', name: 'Other model' })
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  const other = f.control.shell().host.models.find(item => item.providerId === 'codex' && item.id !== f.model.id)!
  const first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  const queued = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'queue', text: 'Synthetic queued brief' })
  expect(queued).toMatchObject({ status: 'ok', receipt: { deliveryState: 'queued' } })
  await f.finish(f.id)
  // The fake provider takes the new model as a real one does, so main sees it confirmed.
  const execute = f.workspace.adapters.codex.execute.bind(f.workspace.adapters.codex)
  vi.spyOn(f.workspace.adapters.codex, 'execute').mockImplementation(async command => {
    const thread = f.workspace.adapters.codex.state.threads.find(item => 'threadId' in command && item.id === command.threadId)
    if (thread && command.type === 'configure-thread') Object.assign(thread, command.modelId ? { modelId: command.modelId } : {}, command.reasoningEffort ? { reasoningEffort: command.reasoningEffort } : {})
    return execute(command)
  })
  // Resting, Watcher takes the new model while its send waits queued and the thread it started still works.
  expect(await f.service.open({ provider: 'codex', modelId: other.id, reasoningEffort: 'low' })).toMatchObject({ status: 'ok', state: { current: { target: { threadId: f.id } } } })
  expect(f.control.watcherSnapshot().threads.find(thread => thread.id === f.id)!.modelId).toBe(other.id)
  expect(f.control.watcherRecords.copy().operations.find(item => item.id === (queued as { receipt: { operationId: string } }).receipt.operationId)!.deliveryState).toBe('queued')
  // A provider change no longer waits for that queued brief: the new Watcher takes it over, and it goes when its thread's
  // turn ends, once, under the receipt it was queued with.
  await f.control.commandShell({ type: 'connect', provider: 'claude' })
  const claude = f.control.watcherSnapshot().models.find(item => item.providerId === 'claude' && item.ready)!
  expect(await f.service.open({ provider: 'claude', modelId: claude.id })).toMatchObject({ status: 'ok', state: { current: { provider: 'claude' } } })
  expect(f.service.state().history.at(-1)!.target.threadId).toBe(f.id)
  const operationId = (queued as { receipt: { operationId: string } }).receipt.operationId
  expect(f.control.watcherRecords.copy().operations.find(item => item.id === operationId)!.deliveryState).toBe('queued')
  const worker = f.native(first.target.threadId)
  worker.status = 'idle'; worker.lastTurn = { id: randomUUID(), status: 'completed' }
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  await vi.waitFor(() => expect(f.control.watcherRecords.copy().operations.find(item => item.id === operationId)!.deliveryState).toBe('accepted'))
  expect(f.native(first.target.threadId).messages.filter(message => message.role === 'user' && message.text.includes('Synthetic queued brief'))).toHaveLength(1)
})

it('keeps Watcher’s model and effort chosen while it works, from the phone’s open and the desktop’s chip, and takes them before its next turn', async () => {
  const f = await fixture()
  f.workspace.adapters.codex.state.models.push({ ...f.workspace.adapters.codex.state.models[0]!, id: 'fake:other', name: 'Other model' })
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  const other = f.control.shell().host.models.find(item => item.providerId === 'codex' && item.id !== f.model.id)!
  // The fake provider takes a model change as a real one does, so main sees it confirmed.
  const execute = f.workspace.adapters.codex.execute.bind(f.workspace.adapters.codex)
  vi.spyOn(f.workspace.adapters.codex, 'execute').mockImplementation(async command => {
    const thread = f.workspace.adapters.codex.state.threads.find(item => 'threadId' in command && item.id === command.threadId)
    if (thread && command.type === 'configure-thread') Object.assign(thread, command.modelId ? { modelId: command.modelId } : {}, command.reasoningEffort ? { reasoningEffort: command.reasoningEffort } : {})
    return execute(command)
  })
  const started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  // Watcher works, and the worker's finish waits for it as news, as it does every minute or two in use.
  expect(f.native(f.id).status).toBe('running')
  await f.finish(started.target.threadId)
  await vi.waitFor(() => expect(waitingNews(f)).toBeDefined(), { timeout: 15_000 })
  const session = f.native(f.id).id, before = f.workspace.adapters.codex.commands.length
  // The phone's change and Settings' go through open: kept for Watcher's next turn, not refused.
  expect(await f.service.open({ provider: 'codex', modelId: other.id, reasoningEffort: 'low' }))
    .toMatchObject({ status: 'ok', state: { nextTurnOptions: { modelId: other.id, reasoningEffort: 'low' } } })
  // A desktop chip names one setting; it joins what waits.
  expect((await f.control.commandShell({ type: 'configure-thread', threadId: f.id, reasoningEffort: 'high' })).error).toBeNull()
  expect(f.service.state().nextTurnOptions).toEqual({ modelId: other.id, reasoningEffort: 'high' })
  expect(new WatcherPhoneService(f.control, f.service).state(false).nextTurnOptions).toEqual({ modelId: other.id, reasoningEffort: 'high' })
  // Nothing reaches the provider while Watcher works.
  expect(f.workspace.adapters.codex.commands.slice(before).filter(item => item.type === 'configure-thread')).toEqual([])
  const watcherThread = () => f.control.watcherSnapshot().threads.find(thread => thread.id === f.id)!
  expect(watcherThread().modelId).toBe(f.model.id)
  // Watcher rests: the choice goes first, then the news, so the news turn runs on the new model.
  await f.finish(f.id)
  const toWatcher = () => f.workspace.adapters.codex.commands.slice(before).filter(item => 'threadId' in item && item.threadId === session)
  await vi.waitFor(() => expect(toWatcher().some(item => item.type === 'send')).toBe(true), { timeout: 15_000 })
  expect(toWatcher().map(item => item.type).filter(type => type === 'configure-thread' || type === 'send').slice(0, 2)).toEqual(['configure-thread', 'send'])
  expect(toWatcher().find(item => item.type === 'configure-thread')).toMatchObject({ reasoningEffort: 'high' })
  await vi.waitFor(() => expect(watcherThread()).toMatchObject({ modelId: other.id, reasoningEffort: 'high' }))
  expect(f.service.state().nextTurnOptions).toBeUndefined()
})

it('follows a kept change on its way to Watcher’s provider with the choice made meanwhile, even back to the model Watcher ran on', async () => {
  const f = await fixture()
  f.workspace.adapters.codex.state.models.push({ ...f.workspace.adapters.codex.state.models[0]!, id: 'fake:other', name: 'Other model' })
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  const other = f.control.shell().host.models.find(item => item.providerId === 'codex' && item.id !== f.model.id)!
  // The first change waits at the provider until released; each one is taken as a real provider takes it.
  const held = deferred<void>()
  let configures = 0
  const execute = f.workspace.adapters.codex.execute.bind(f.workspace.adapters.codex)
  vi.spyOn(f.workspace.adapters.codex, 'execute').mockImplementation(async command => {
    const thread = f.workspace.adapters.codex.state.threads.find(item => 'threadId' in command && item.id === command.threadId)
    if (thread && command.type === 'configure-thread') {
      if (++configures === 1) await held.promise
      Object.assign(thread, command.modelId ? { modelId: command.modelId } : {}, command.reasoningEffort ? { reasoningEffort: command.reasoningEffort } : {})
    }
    return execute(command)
  })
  const watcherThread = () => f.control.watcherSnapshot().threads.find(thread => thread.id === f.id)!
  expect(await f.service.open({ provider: 'codex', modelId: other.id })).toMatchObject({ status: 'ok', state: { nextTurnOptions: { modelId: other.id } } })
  await f.finish(f.id)
  await vi.waitFor(() => expect(configures).toBe(1))
  // Back to what Watcher still reports, while the first change is on its way: kept, so it follows rather than being lost.
  expect(await f.service.open({ provider: 'codex', modelId: f.model.id })).toMatchObject({ status: 'ok', state: { nextTurnOptions: { modelId: f.model.id } } })
  held.resolve()
  await vi.waitFor(() => expect(configures).toBe(2))
  await vi.waitFor(() => expect(watcherThread().modelId).toBe(f.model.id))
  await vi.waitFor(() => expect(f.service.state().nextTurnOptions).toBeUndefined())
})

it('keeps showing a kept change whose result the provider never gave, and sends it once', async () => {
  const f = await fixture()
  f.workspace.adapters.codex.state.models.push({ ...f.workspace.adapters.codex.state.models[0]!, id: 'fake:other', name: 'Other model' })
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  const other = f.control.shell().host.models.find(item => item.providerId === 'codex' && item.id !== f.model.id)!
  let configures = 0
  const execute = f.workspace.adapters.codex.execute.bind(f.workspace.adapters.codex)
  vi.spyOn(f.workspace.adapters.codex, 'execute').mockImplementation(async command => {
    if (command.type === 'configure-thread') { configures++; return { accepted: false, uncertain: true } }
    return execute(command)
  })
  expect(await f.service.open({ provider: 'codex', modelId: other.id })).toMatchObject({ status: 'ok' })
  await f.finish(f.id)
  await vi.waitFor(() => expect(configures).toBe(1))
  // Main keeps it and asks again before Watcher's next turn: the chips keep the choice, and nothing says it failed.
  await vi.waitFor(() => expect(f.control.settingsUnconfirmed(f.id)).toBe(true))
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(f.service.state()).toMatchObject({ nextTurnOptions: { modelId: other.id }, recoveryNotice: null })
  expect(configures).toBe(1)
})

it('changes Watcher’s provider at rest when its only queued send waits for the user’s review, not a working thread', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  const queued = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'queue', text: 'Synthetic queued follow-up' })
  expect(queued).toMatchObject({ status: 'ok', receipt: { deliveryState: 'queued' } })
  // The worker's turn ends without confirming it finished: its queue waits for the user, and the send with it, for good.
  const worker = f.native(first.target.threadId)
  worker.status = 'idle'; worker.lastTurn = { id: randomUUID(), status: 'interrupted' }
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  await vi.waitFor(() => expect(f.control.shell().followups?.find(item => item.text === 'Synthetic queued follow-up')?.status).toBe('paused'))
  await f.finish(f.id)
  await f.control.commandShell({ type: 'connect', provider: 'claude' })
  const claude = f.control.watcherSnapshot().models.find(item => item.providerId === 'claude' && item.ready)!
  // Watcher rests and no thread is working on its behalf: nothing of Watcher's holds the change.
  expect(await f.service.open({ provider: 'claude', modelId: claude.id })).toMatchObject({ status: 'ok' })
  expect(f.service.state().current!.provider).toBe('claude')
  expect(f.service.state().history.at(-1)!.target.threadId).toBe(f.id)
})

it('changes Watcher’s model or effort while a send to another thread has been unconfirmed for days, set aside and through a restart, as Settings asks (#1325)', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(first.target.threadId)
  f.workspace.adapters.codex.state.models.push({ ...f.workspace.adapters.codex.state.models[0]!, id: 'fake:other', name: 'Other model' })
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  const other = f.control.shell().host.models.find(item => item.providerId === 'codex' && item.id !== f.model.id)!
  // The provider never says whether the brief arrived, and takes a model change as a real one does.
  const execute = f.workspace.adapters.codex.execute.bind(f.workspace.adapters.codex)
  vi.spyOn(f.workspace.adapters.codex, 'execute').mockImplementation(async command => {
    if (command.type === 'send' && command.text === 'Synthetic lost brief') return { accepted: false, uncertain: true }
    const thread = f.workspace.adapters.codex.state.threads.find(item => 'threadId' in command && item.id === command.threadId)
    if (thread && command.type === 'configure-thread') Object.assign(thread, command.modelId ? { modelId: command.modelId } : {}, command.reasoningEffort ? { reasoningEffort: command.reasoningEffort } : {})
    return execute(command)
  })
  const sent = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'now', text: 'Synthetic lost brief' })
  expect(sent).toMatchObject({ receipt: { deliveryState: 'uncertain' } })
  const operationId = (sent as { receipt: { operationId: string } }).receipt.operationId
  await f.control.watcherRecords.update(record => { Object.assign(record.operations.find(item => item.id === operationId)!, { createdAt: '2026-10-20T19:32:52.723Z', updatedAt: '2026-10-20T19:33:12.949Z' }) })
  await f.finish(f.id)
  // Watcher rests. A send to another thread that nothing can settle never holds its own model or effort.
  expect(await f.service.open({ provider: 'codex', modelId: other.id, reasoningEffort: 'low' })).toMatchObject({ status: 'ok', state: { current: { target: { threadId: f.id } } } })
  expect(f.control.watcherSnapshot().threads.find(thread => thread.id === f.id)!.modelId).toBe(other.id)
  expect(f.control.watcherRecords.copy().operations.find(item => item.id === operationId)!.deliveryState).toBe('uncertain')
  // Set aside in its own thread, as the owner's were, then Sotto restarts: loading reads the delivery as unconfirmed again
  // and marks the send so once more, and the change still goes through.
  const draftId = f.control.watcherRecords.copy().operations.find(item => item.id === operationId)!.draftId!
  expect((await f.control.commandShell({ type: 'set-aside-send', threadId: first.target.threadId, draftId })).error).toBeNull()
  f.service.close(); await f.tools.close(); f.control.dispose(); await f.control.closed()
  const control = f.create(), service = new WatcherService({ directory: f.root, host: f.workspace.host, control, historyEnabled: () => true })
  const tools = new WatcherToolServer(service); f.workspace.host.useWatcherTools(tools)
  cleanups.push(async () => { service.close(); await tools.close(); control.dispose(); await control.closed() })
  await control.start(); await control.commandShell({ type: 'connect', provider: 'codex' }); await service.recover()
  expect(control.watcherSendRecords().deliveries.find(item => item.draftId === draftId)).toMatchObject({ status: 'uncertain', setAside: true })
  expect(control.watcherRecords.copy().operations.find(item => item.id === operationId)!.deliveryState).toBe('uncertain')
  expect(await service.open({ provider: 'codex', modelId: f.model.id, reasoningEffort: 'low' })).toMatchObject({ status: 'ok', state: { current: { target: { threadId: f.id } } } })
  expect(control.watcherSnapshot().threads.find(thread => thread.id === f.id)!.modelId).toBe(f.model.id)
})

it('lets a Watcher send whose prompt the user set aside hold nothing open, while it stays unconfirmed (#1325)', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(first.target.threadId)
  const native = f.workspace.adapters.codex.execute.bind(f.workspace.adapters.codex)
  vi.spyOn(f.workspace.adapters.codex, 'execute').mockImplementation(async command =>
    command.type === 'send' && command.text === 'Synthetic unconfirmed brief' ? { accepted: false, uncertain: true } : native(command))
  const sent = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'now', text: 'Synthetic unconfirmed brief' })
  expect(sent).toMatchObject({ receipt: { deliveryState: 'uncertain' } })
  const operation = f.control.watcherRecords.copy().operations.find(item => item.id === (sent as { receipt: { operationId: string } }).receipt.operationId)!
  const settle = () => f.call('settle_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target })
  expect(await settle()).toMatchObject({ status: 'refused', code: 'DELIVERY_UNCERTAIN' })
  // Continue with a new message, in the worker's own thread: Sotto will never send that prompt again.
  expect((await f.control.commandShell({ type: 'set-aside-send', threadId: first.target.threadId, draftId: operation.draftId! })).error).toBeNull()
  // The user's fresh message there is confirmed, which lets automatic work go on (#1156).
  expect((await f.control.commandShell({ type: 'manual-send', threadId: first.target.threadId, draftId: randomUUID(), text: 'Synthetic fresh user message' })).error).toBeNull()
  await f.finish(first.target.threadId)
  expect(await settle()).not.toMatchObject({ code: 'DELIVERY_UNCERTAIN' })
  // Nothing proves it arrived, so its receipt still says so.
  expect(f.control.watcherRecords.copy().operations.find(item => item.id === operation.id)!.deliveryState).toBe('uncertain')
})


it('refuses settle_thread while sub-agents still work or are not known to have ended', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(first.target.threadId)
  const summaries = f.workspace.host as unknown as { subagentSummaries: Map<string, NonNullable<AgentThread['subagentSummary']>> }
  const agents = async (summary: NonNullable<AgentThread['subagentSummary']>) => {
    summaries.subagentSummaries.set(first.target.threadId, summary)
    f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  }
  const settle = () => f.call('settle_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target })
  const settled = () => Boolean(f.control.watcherSnapshot().threads.find(item => item.id === first.target.threadId)!.workspaceSettledAt)
  await agents({ total: 3, working: 3, completed: 0, failed: 0, interrupted: 0, unknown: 0 })
  expect(await settle()).toMatchObject({ status: 'refused', code: 'BACKGROUND_WORK_RUNNING' })
  await agents({ total: 3, working: 0, completed: 2, failed: 0, interrupted: 0, unknown: 1 })
  expect(await settle()).toMatchObject({ status: 'refused', code: 'BACKGROUND_WORK_RUNNING' })
  expect(settled()).toBe(false)
  await agents({ total: 3, working: 0, completed: 3, failed: 0, interrupted: 0, unknown: 0 })
  expect(await settle()).toMatchObject({ status: 'ok' })
  expect(settled()).toBe(true)
})

it('refuses settle_thread while its last turn still reads running, or while a thread it delegated to still works', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  const settle = () => f.call('settle_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target })
  // The provider says idle before the turn's completion arrives.
  const worker = f.native(first.target.threadId)
  worker.status = 'idle'; worker.lastTurn = { id: randomUUID(), status: 'running' }
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(await settle()).toMatchObject({ status: 'refused', code: 'THREAD_BUSY' })
  await f.finish(first.target.threadId)
  // A thread it delegated to settles with it, and is still working.
  const child = randomUUID()
  expect((await f.control.commandShell({ type: 'create-thread', threadId: child, projectId: f.project.id, modelId: f.model.id, title: 'Synthetic delegated', workingCopy: 'shared' })).error).toBeNull()
  expect((await f.control.commandShell({ type: 'manual-send', threadId: child, draftId: randomUUID(), text: 'Synthetic delegated brief' })).error).toBeNull()
  await f.workspace.host.setDelegatedBy(child, first.target.threadId)
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(f.control.watcherSnapshot().threads.find(item => item.id === child)!.status).toBe('running')
  expect(await settle()).toMatchObject({ status: 'refused', code: 'BACKGROUND_WORK_RUNNING' })
  await f.finish(child)
  expect(await settle()).toMatchObject({ status: 'ok' })
})

it.each([false, true])('leaves Watcher read markers untouched when a descendant refuses settlement (already read: %s)', async alreadyRead => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(first.target.threadId)
  const child = randomUUID(), target = { hostId: first.target.hostId, threadId: child }
  expect((await f.control.commandShell({ type: 'create-thread', threadId: child, projectId: f.project.id, modelId: f.model.id,
    title: 'Synthetic busy child', workingCopy: 'shared' })).error).toBeNull()
  await f.workspace.host.setDelegatedBy(child, first.target.threadId)
  expect((await f.control.commandShell({ type: 'manual-send', threadId: child, draftId: randomUUID(), text: 'Synthetic unseen work' })).error).toBeNull()
  if (alreadyRead) {
    expect(await f.call('read_thread', { target })).toMatchObject({ status: 'ok' })
    await f.control.watcherRecords.update(record => { record.reads.find(item => item.target.threadId === child)!.readAt = '2026-01-01T00:00:00.000Z' })
  }
  const reads = structuredClone(f.control.watcherRecords.copy().reads)
  expect(reads.some(item => item.target.threadId === child)).toBe(alreadyRead)
  expect(await f.call('settle_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target }))
    .toMatchObject({ status: 'refused', code: 'BACKGROUND_WORK_RUNNING' })
  expect(f.control.watcherRecords.copy().reads).toEqual(reads)
})

it.each(['completed', 'busy', 'cached', 'disconnected', 'new-turn', 'writer-turn'] as const)('refreshes only blocking descendants before settlement: %s', async outcome => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(first.target.threadId)
  const child = randomUUID(), idle = randomUUID()
  for (const [id, title] of [[child, 'Synthetic blocking child'], [idle, 'Synthetic idle child']] as const) {
    expect((await f.control.commandShell({ type: 'create-thread', threadId: id, projectId: f.project.id, modelId: f.model.id, title, workingCopy: 'shared' })).error).toBeNull()
    await f.workspace.host.setDelegatedBy(id, first.target.threadId)
  }
  expect((await f.control.commandShell({ type: 'manual-send', threadId: child, draftId: randomUUID(), text: 'Synthetic delegated brief' })).error).toBeNull()
  // Only the provider has the completion: the coordinator's child still says running at the settle preflight.
  const native = f.native(child)
  native.status = 'idle'; native.lastTurn = { id: randomUUID(), status: outcome === 'busy' ? 'running' : 'completed' }
  if (outcome === 'disconnected') native.clientConnected = false
  expect(f.control.watcherSnapshot().threads.find(thread => thread.id === child)!.status).toBe('running')
  const read = f.workspace.host.watcherRead.bind(f.workspace.host), entered = deferred<void>(), release = deferred<void>()
  const refresh = vi.spyOn(f.workspace.host, 'watcherRead').mockImplementation(async (id, after, limit) => {
    entered.resolve()
    if (outcome === 'new-turn') await release.promise
    const result = await read(id, after, limit)
    return outcome === 'cached' && result ? { ...result, availability: 'unavailable' } : result
  })
  if (outcome === 'writer-turn') {
    const commandFromWatcher = f.control.commandFromWatcher.bind(f.control)
    vi.spyOn(f.control, 'commandFromWatcher').mockImplementation(async (command, origin) => {
      if (command.type === 'settle-thread') {
        native.messages.push({ id: randomUUID(), role: 'user', text: 'Synthetic instruction before the write', createdAt: new Date().toISOString() })
        f.workspace.adapters.codex.emit()
        await f.control.commandShell({ type: 'refresh', provider: 'codex' })
      }
      return commandFromWatcher(command, origin)
    })
  }
  const reads = structuredClone(f.control.watcherRecords.copy().reads)
  const pending = f.call('settle_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target })
  if (outcome === 'new-turn') {
    await entered.promise
    native.messages.push({ id: randomUUID(), role: 'user', text: 'Synthetic newer instruction', createdAt: new Date().toISOString() })
    // Even a newer turn that has already finished cannot be put aside by the older settle.
    native.lastTurn = { id: native.messages.at(-1)!.id, status: 'completed' }
    release.resolve()
  }
  const result = await pending
  expect(f.control.watcherRecords.copy().reads).toEqual(reads)
  expect(refresh.mock.calls.map(([id]) => id)).toEqual([child])
  expect(result).toMatchObject(outcome === 'completed' ? { status: 'ok' } : { status: 'refused', code: outcome === 'busy' ? 'BACKGROUND_WORK_RUNNING'
    : outcome === 'new-turn' || outcome === 'writer-turn' ? 'TARGET_CHANGED' : 'HISTORY_UNAVAILABLE' })
  if (result.status === 'refused') {
    expect(result.message).toContain(child)
    expect(result.message).toContain('Synthetic blocking child')
    if (outcome === 'busy') expect(result.message).toContain('lastTurn.status=running')
    if (outcome === 'cached' || outcome === 'disconnected') expect(result.message).toContain('unavailable')
  }
  expect(Boolean(f.control.watcherSnapshot().threads.find(thread => thread.id === first.target.threadId)!.workspaceSettledAt)).toBe(outcome === 'completed')
})

it('refunds a coordinator preparation refusal returned as a failed result', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(first.target.threadId)
  const native = f.workspace.adapters.codex.execute.bind(f.workspace.adapters.codex)
  vi.spyOn(f.workspace.adapters.codex, 'execute').mockImplementation(async command => { if (command.type === 'send' && command.text === 'Synthetic preparation refused') throw new Error('Synthetic preparation failure'); return native(command) })
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'now', text: 'Synthetic preparation refused' }))
    .toMatchObject({ status: 'refused', code: 'PROVIDER_UNAVAILABLE', receipt: { deliveryState: 'failed' } })
  expect(f.service.state().requests[0]!.participants[0]!.promptCount).toBe(1)
})

it('answers a start whose first prompt the provider refused with the provider\'s own words (#2778)', async () => {
  const f = await fixture()
  const native = f.workspace.adapters.codex.execute.bind(f.workspace.adapters.codex)
  const refusal = 'Synthetic refusal: start the prompt with a listed skill. Nothing was sent.'
  vi.spyOn(f.workspace.adapters.codex, 'execute').mockImplementation(async command => { if (command.type === 'send') throw new Error(refusal); return native(command) })
  const input = f.start()
  expect(await f.call('start_thread', input)).toMatchObject({ status: 'refused', code: 'PROVIDER_UNAVAILABLE', message: refusal, receipt: { deliveryState: 'failed' } })
  // The record keeps only the code, so a retry of the same call reads it back without the words.
  expect(await f.call('start_thread', input)).toMatchObject({ status: 'refused', code: 'PROVIDER_UNAVAILABLE', message: 'The operation could not be completed. Read its receipt before trying again.' })
})

it('keeps an unacknowledged native Stop uncertain in its original receipt', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  const native = f.workspace.adapters.codex.execute.bind(f.workspace.adapters.codex)
  vi.spyOn(f.workspace.adapters.codex, 'execute').mockImplementation(async command => command.type === 'interrupt' ? { accepted: false, uncertain: true } : native(command))
  expect(await f.call('stop_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target }))
    .toMatchObject({ status: 'ok', receipt: { deliveryState: 'uncertain' }, stopRequested: true })
  expect(f.service.startsInFlight()).toBe(1)
  await f.finish(first.target.threadId)
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(f.service.state().receipts.at(-1)!.deliveryState).toBe('accepted')
  expect(f.service.startsInFlight()).toBe(0)
})

/** Sotto's wake-ups for Watcher are shown nowhere, so these read the coordinator's own queue and the news its send carries. */
const queued = (f: Awaited<ReturnType<typeof fixture>>) => storedFollowups(f.control)
const waitingNews = (f: Awaited<ReturnType<typeof fixture>>): string | undefined => {
  const item = queued(f).find(candidate => candidate.threadId === f.id && candidate.wakeUp)
  return item && (watcherWakeUpNote(item.news ?? []) ?? '')
}
/** Whether Watcher's waiting wake-up holds evidence news: its line is only what changed, which the note works out as it goes (#2232). */
const waitingEvidence = (f: Awaited<ReturnType<typeof fixture>>): boolean => queued(f).some(candidate => candidate.threadId === f.id && candidate.wakeUp
  && (candidate.news ?? []).some(item => isWatcherNews(item) && item.events.some(event => event.kind === 'evidence-changed')))

it.each(['finish', 'question', 'permission', 'failure'] as const)('wakes the master from fake-provider %s through the existing queue without answering', async kind => {
  const clock = new ManualScheduler(), f = await fixture(false, { clock }), started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  const binding = f.workspace.registry.byThread(started.target.threadId)!
  const native = f.workspace.adapters.codex.state.threads.find(thread => thread.id === binding.sessionId)!
  // Keep the master busy while news folds, then release its real follow-up pump.
  if (kind === 'question') native.requests = [{ id: 'private-card', kind: 'question', text: 'private_worker_question_82ac', options: [] }]
  else if (kind === 'permission') native.requests = [{ id: 'private-permission', kind: 'permission', text: 'private_worker_command_91cd', options: [], context: { toolName: 'Bash', command: 'private_worker_command_91cd', summary: 'Runs the build' } }]
  else { native.status = kind === 'failure' ? 'error' : 'idle'; native.lastTurn = { id: 'wake-proof-turn', status: kind === 'failure' ? 'failed' : 'completed' }; if (kind === 'failure') native.activities = [{ id: 'native-error', turnId: 'wake-proof-turn', sequence: 0, kind: 'turn', status: 'failed', title: 'private_worker_error_73ff' }] }
  f.workspace.adapters.codex.emit()
  await drainWorkspace([f.workspace.host])
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  await vi.waitFor(() => expect(waitingNews(f)).toBeDefined(), { timeout: 15_000 })
  const expected = kind === 'finish' ? 'foreground turn finished' : kind === 'failure' ? 'turn failed' : 'waits on the user to answer'
  expect(waitingNews(f)).toContain(expected)
  expect(waitingNews(f)).not.toMatch(/private_worker_(question|error|command)/)
  // Waiting, it is in no queue panel or transcript.
  expect(f.control.shell().followups?.filter(item => item.threadId === f.id)).toEqual([])
  if (kind === 'failure') expect(f.service.state().watchedThreads.find(thread => thread.target.threadId === started.target.threadId)!.evidence)
    .toEqual(expect.arrayContaining([expect.objectContaining({ source: 'native-turn', fact: 'turn-failed', failureCategory: 'provider-turn-failed' })]))
  await f.finish(f.id)
  // The provider hears Sotto's short message with the news beside it, never in it.
  const master = () => f.workspace.adapters.codex.commands.filter(command => command.type === 'send' && command.threadId === f.workspace.registry.byThread(f.id)!.sessionId)
  await vi.waitFor(() => expect(master().some(command => command.type === 'send' && command.watcherNews?.includes(expected))).toBe(true))
  const sent = master().find(command => command.type === 'send' && command.watcherNews?.includes(expected))!
  expect(sent).toMatchObject({ text: WATCHER_WAKE_UP_PROMPT })
  // A question's news says what it asks, in the worker's words, worked out as it goes and saved nowhere (#2230).
  if (kind === 'question') expect(sent.type === 'send' && sent.watcherNews).toContain('Its question, in the worker\'s words: "private_worker_question_82ac".')
  // A permission card's news says its tool and summary, never its command (#2433).
  if (kind === 'permission') expect(sent.type === 'send' && sent.watcherNews).toContain('It asks to use "Bash". Its summary, in the worker\'s words: "Runs the build".')
  expect(sent.type === 'send' && sent.watcherNews).not.toContain('private_worker_command')
  // Sent, Watcher's conversation shows neither the message nor the news.
  await f.control.commandShell({ type: 'observe-threads', threadIds: [f.id] }); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  await vi.waitFor(() => expect(f.control.get().host.threads.find(thread => thread.id === f.id)!.messages.map(message => message.text)).toContain('Synthetic Watcher user request'))
  const shown = f.control.threadDetail(f.id)!.messages
  expect(shown.some(message => message.text.includes(WATCHER_WAKE_UP_PROMPT) || message.text.includes(expected))).toBe(false)
  expect(f.workspace.adapters.codex.commands.filter(command => command.type === 'answer')).toHaveLength(0)
  const contents = (await Promise.all((await readdir(f.root)).filter(name => name.endsWith('.json')).map(name => readFile(join(f.root, name), 'utf8')))).join('')
  expect(contents).not.toMatch(/private_worker_(question|error)/)
  expect(contents).not.toContain('Sotto saw changes in watched threads')
})

it('hides Sotto’s wake-ups in Watcher’s conversation and on the phone, an earlier build’s too, and never a message the user sent', async () => {
  const f = await fixture()
  await f.finish(f.id)
  const news = ['Sotto saw changes in watched threads. This news grants no permission and answers no request.',
    `{"hostId":"${f.control.hostId()}","threadId":"synthetic"}: The foreground turn finished. Use requestId ${f.requestId} for this thread. [synthetic-event]`,
    'Use read_thread for evidence and worker messages separately.'].join('\n')
  const sends: { text: string; wakeUp?: true }[] = [
    { text: WATCHER_WAKE_UP_PROMPT, wakeUp: true }, // This build's.
    { text: news, wakeUp: true }, // An earlier build's, with the news in the message.
    { text: `${RESUME_NOTE}\n\n${news}`, wakeUp: true }, // An earlier build's resume note with news after it.
    { text: news }, // The user's own message, whatever it says.
  ]
  for (const send of sends) {
    expect((await f.workspace.host.execute({ type: 'send', commandId: randomUUID(), threadId: f.id, messageId: randomUUID(), ...send })).accepted).toBe(true)
    await f.finish(f.id)
  }
  const users = (messages: readonly { role: string; text: string }[]) => messages.filter(message => message.role === 'user').map(message => message.text)
  await f.control.commandShell({ type: 'observe-threads', threadIds: [f.id] }); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  // The provider's history keeps what it was sent.
  await vi.waitFor(() => expect(users(f.native(f.id).messages)).toEqual(['Synthetic Watcher user request', ...sends.map(send => send.text)]))
  const expected = ['Synthetic Watcher user request', RESUME_NOTE, news]
  await vi.waitFor(() => expect(users(f.control.threadDetail(f.id)!.messages)).toEqual(expected))
  expect(users(f.control.get().host.threads.find(thread => thread.id === f.id)!.messages)).toEqual(expected)
  expect(users(new WatcherPhoneService(f.control, f.service).state(false).conversation.messages)).toEqual(expected)
  // A row quotes the user's last message, never a wake-up of Sotto's that came after it.
  expect(f.control.shell().host.threads.find(thread => thread.id === f.id)!.summary?.lastUser?.text).toBe(news)
  expect((await f.workspace.host.execute({ type: 'send', commandId: randomUUID(), threadId: f.id, messageId: randomUUID(), text: WATCHER_WAKE_UP_PROMPT, wakeUp: true })).accepted).toBe(true)
  await f.finish(f.id); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  await vi.waitFor(() => expect(users(f.native(f.id).messages).at(-1)).toBe(WATCHER_WAKE_UP_PROMPT))
  await vi.waitFor(() => expect(f.control.get().host.threads.find(thread => thread.id === f.id)!.wakeUpMessageIds?.length).toBe(4))
  for (const thread of [f.control.shell(), f.control.get()].map(state => state.host.threads.find(item => item.id === f.id)!)) {
    expect(thread.summary?.lastUser?.text ?? '').not.toContain(WATCHER_WAKE_UP_PROMPT)
  }
  // An unchanged history is presented as the same array on every publish, so nothing downstream copies or rebuilds it.
  const presented = (thread: AgentThread) => (f.control as unknown as { presentedMessages(item: AgentThread): readonly unknown[] }).presentedMessages(thread)
  const watcher = f.control.watcherSnapshot().threads.find(thread => thread.id === f.id)!
  const first = presented(watcher)
  expect(first).not.toBe(watcher.messages)
  expect(presented(watcher)).toBe(first)
})

/** Watcher's wake-up queued behind its own running turn, holding a worker's question. */
async function heldQuestion(f: Awaited<ReturnType<typeof fixture>>, clock?: ManualScheduler) {
  const started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  const worker = f.native(started.target.threadId)
  worker.requests = [{ id: 'held-card', kind: 'question', text: 'Synthetic question', options: [] }]
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  await drainWorkspace([f.workspace.host])
  if (clock) await advanceNews(f, clock, SHORT_BATCH.maxMs)
  await vi.waitFor(() => expect(waitingNews(f)).toContain('waits on the user to answer'), { timeout: 15_000 })
  const master = f.workspace.registry.byThread(f.id)!.sessionId
  const sends = (words?: string) => f.workspace.adapters.codex.commands.filter(command => command.type === 'send' && command.threadId === master
    && command.watcherNews !== undefined && (words === undefined || command.watcherNews.includes(words)))
  return { started, worker, master, sends, hidden: () => queued(f).filter(item => item.threadId === f.id && item.wakeUp) }
}
/** Finish each batch and the queue work it admitted before advancing to the next deadline. */
async function advanceNews(f: Awaited<ReturnType<typeof fixture>>, clock: ManualScheduler, ms: number): Promise<void> {
  await clock.advance(ms, async () => { await f.service.wakes.drained(); await f.control.followupsSettled() })
}
/** The provider refuses Watcher's wake-ups, every one or the first `times`. */
function refuseWakeUps(f: Awaited<ReturnType<typeof fixture>>, master: string, times = Infinity) {
  const execute = f.workspace.adapters.codex.execute.bind(f.workspace.adapters.codex), refused = { count: 0 }
  vi.spyOn(f.workspace.adapters.codex, 'execute').mockImplementation(async command => {
    if (command.type === 'send' && command.threadId === master && command.watcherNews && refused.count < times) { refused.count++; throw new Error('Synthetic native pre-write failure') }
    return execute(command)
  })
  return refused
}

it('lets a Stop of Watcher hold its wake-up no one is shown without pausing it, and sends the news once Watcher next comes to rest', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), { sends, hidden } = await heldQuestion(f, clock)
  // The user stops Watcher. The wake-up is never paused, since no one is shown it to resume: it leaves unsent, its news kept.
  expect((await f.control.commandShell({ type: 'interrupt', threadId: f.id })).error).toBeNull()
  await f.control.followupsSettled()
  expect(hidden()).toEqual([])
  expect(f.control.shell().followups?.filter(item => item.threadId === f.id)).toEqual([])
  await advanceNews(f, clock, 3_000)
  expect(sends()).toHaveLength(0)
  // The user asks Watcher something; when that turn ends, Watcher rests, and the news goes.
  expect((await f.control.commandShell({ type: 'manual-send', threadId: f.id, draftId: randomUUID(), text: 'Synthetic second request' })).error).toBeNull()
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  await f.finish(f.id)
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  await vi.waitFor(() => expect(sends('waits on the user to answer')).toHaveLength(1), { timeout: 15_000 })
}, 40_000)

it('records the request its news says waits on the user with the wake-up, and places its card in the room, without Watcher answering it', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), { started, sends } = await heldQuestion(f, clock)
  const execute = f.workspace.host.execute.bind(f.workspace.host), recorded: unknown[] = []
  vi.spyOn(f.workspace.host, 'execute').mockImplementation(async command => {
    if (command.type === 'send' && command.threadId === f.id && command.wakeUp) recorded.push(command.watcherAsks)
    return execute(command)
  })
  await f.control.commandShell({ type: 'observe-threads', threadIds: [f.id] })
  await f.finish(f.id)
  await vi.waitFor(() => expect(sends('waits on the user to answer')).toHaveLength(1), { timeout: 15_000 })
  const ask = { target: started.target, requestCardId: 'held-card', kind: 'question' }
  expect(recorded).toEqual([[ask]])
  // The provider hears the news beside its message, never the asks, and the room places the card from the host's record.
  expect(sends().every(command => !('watcherAsks' in command))).toBe(true)
  // While the turn the wake-up began still runs with no reply, the card waits for it; once the turn ends it is placed.
  expect(f.service.state().asks).toEqual([])
  await f.finish(f.id)
  await vi.waitFor(() => expect(f.service.state().asks).toEqual([expect.objectContaining(ask)]), { timeout: 15_000 })
  // Nothing answered the worker's request: only the user's own answer from its card does that.
  expect(f.workspace.adapters.codex.commands.filter(command => command.type === 'answer')).toEqual([])
}, 40_000)

/** The wake-up IDs the coordinator's saved state remembers as told, read from disk as a restart would read them. */
async function savedTold(root: string): Promise<string[]> {
  return (await savedWatcherRecord<{ wakeEventIds?: string[] }>(root))?.wakeEventIds ?? []
}

it('saves a refused wake-up’s news as untold before the wake-up leaves the queue, so a crash between loses nothing (review P1)', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), { master, hidden } = await heldQuestion(f, clock)
  const events = hidden()[0]!.news!.flatMap(news => 'events' in news ? news.events.map(event => event.id) : [])
  await vi.waitFor(async () => expect(await savedTold(f.root)).toEqual(expect.arrayContaining(events)))
  // Were Sotto to stop at the moment the wake-up leaves, what would the next start read?
  const store = followupStoreOf(f.control), remove = store.removeWakeUp.bind(store), atRemoval: string[][] = []
  vi.spyOn(store, 'removeWakeUp').mockImplementation(async (...ids) => { atRemoval.push(await savedTold(f.root)); return remove(...ids) })
  const refused = refuseWakeUps(f, master, 1)
  await f.finish(f.id)
  await vi.waitFor(() => expect(refused.count).toBe(1), { timeout: 15_000 })
  await vi.waitFor(() => expect(hidden()).toEqual([]))
  expect(atRemoval).toHaveLength(1)
  for (const id of events) expect(atRemoval[0]).not.toContain(id)
}, 40_000)

it('settles a hidden wake-up once when two settles overlap, so a crash while the first saves its news as untold loses nothing (review P1)', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), { hidden } = await heldQuestion(f, clock)
  const item = hidden()[0]!, events = item.news!.flatMap(news => 'events' in news ? news.events.map(event => event.id) : [])
  await vi.waitFor(async () => expect(await savedTold(f.root)).toEqual(expect.arrayContaining(events)))
  // The save of Watcher's record that forgets the wake-up's news is held open, as a slow disk holds it.
  const inner = (f.control as unknown as { watcherRecords: { store: { writeSerialized: (...args: unknown[]) => Promise<void> } } }).watcherRecords.store, write = inner.writeSerialized.bind(inner)
  const entered = deferred<void>(), release = deferred<void>()
  vi.spyOn(inner, 'writeSerialized').mockImplementation(async (...args) => { entered.resolve(); await release.promise; return write(...args) })
  const settle = (f.control as unknown as { settleWatcherWakeUp: (item: unknown, outcome: string) => Promise<void> }).settleWatcherWakeUp.bind(f.control)
  const store = followupStoreOf(f.control), removeWakeUp = vi.spyOn(store, 'removeWakeUp')
  try {
    // The pump withdraws the wake-up, and advisory pruning settles it again while the first save is on its way.
    const first = settle(item, 'withdrawn')
    await entered.promise
    const second = settle(item, 'withdrawn')
    await Promise.race([second, new Promise(resolve => setTimeout(resolve, 1_000))])
    // Sotto stops here. The next start reads both files: the wake-up is still queued, so its news is dropped and observed afresh.
    expect(removeWakeUp).not.toHaveBeenCalled()
    const saved = JSON.parse(await readFile(join(f.root, 'followups.json'), 'utf8')) as { items: { id: string }[] }
    expect(saved.items.map(entry => entry.id)).toContain(item.id)
    expect(await savedTold(f.root)).toEqual(expect.arrayContaining(events))
    release.resolve(); await Promise.all([first, second])
    expect(removeWakeUp).toHaveBeenCalledTimes(1)
  } finally { release.resolve() }
  expect(hidden()).toEqual([])
  for (const id of events) expect(await savedTold(f.root)).not.toContain(id)
}, 40_000)

it('saves the news of a hidden wake-up as untold again on the next settle when the first save failed, so a crash after loses nothing (review P1)', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), { hidden } = await heldQuestion(f, clock)
  const item = hidden()[0]!, events = item.news!.flatMap(news => 'events' in news ? news.events.map(event => event.id) : [])
  await vi.waitFor(async () => expect(await savedTold(f.root)).toEqual(expect.arrayContaining(events)))
  // The save of Watcher's record that forgets the wake-up's news fails once; memory has forgotten it, the disk has not.
  const inner = (f.control as unknown as { watcherRecords: { store: { writeSerialized: (...args: unknown[]) => Promise<void> } } }).watcherRecords.store, write = inner.writeSerialized.bind(inner)
  let failNext = true
  vi.spyOn(inner, 'writeSerialized').mockImplementation(async (...args) => { if (failNext) { failNext = false; throw new Error('Synthetic disk failure') } return write(...args) })
  const settle = (f.control as unknown as { settleWatcherWakeUp: (item: unknown, outcome: string) => Promise<void> }).settleWatcherWakeUp.bind(f.control)
  await expect(settle(item, 'withdrawn')).rejects.toThrow('Synthetic disk failure')
  expect(hidden().map(entry => entry.id)).toEqual([item.id])
  // A later settle takes it out. Sotto then stops: the next start reads its news as untold, or the wake-up still queued.
  await settle(item, 'withdrawn')
  const saved = JSON.parse(await readFile(join(f.root, 'followups.json'), 'utf8')) as { items: { id: string }[] }
  expect(saved.items.map(entry => entry.id)).not.toContain(item.id)
  for (const id of events) expect(await savedTold(f.root)).not.toContain(id)
}, 40_000)

it('asks a provider that refused a wake-up no one is shown again only with news that needs Watcher, and sends both then', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), { worker, master, sends, hidden } = await heldQuestion(f, clock)
  const refused = refuseWakeUps(f, master, 1)
  await f.finish(f.id)
  await advanceNews(f, clock, 0)
  expect(refused.count).toBe(1)
  expect(hidden()).toEqual([])
  // Nothing new: the provider is not asked again, and nothing is written for it.
  await advanceNews(f, clock, 4_000)
  expect(refused.count).toBe(1); expect(hidden()).toEqual([])
  // The worker's turn fails, its question still open: news that needs Watcher, and the question goes with it.
  worker.status = 'error'; worker.lastTurn = { id: 'stranded-turn', status: 'failed' }
  f.workspace.adapters.codex.emit()
  await drainWorkspace([f.workspace.host])
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  await vi.waitFor(() => expect(sends().some(command => command.type === 'send' && command.watcherNews!.includes('turn failed')
    && command.watcherNews!.includes('waits on the user to answer'))).toBe(true), { timeout: 15_000 })
  expect(refused.count).toBe(1)
}, 40_000)

it('never changes a wake-up no one is shown while it is sent: news that comes then is the next one, and a refusing provider is asked a bounded number of times', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), { worker, master, hidden } = await heldQuestion(f, clock)
  const refused = refuseWakeUps(f, master)
  const entered = deferred<void>(), release = deferred<void>()
  f.workspace.host.setCheckpointHooks({ isBlocked: async () => false, beforeTurn: async id => { if (id === f.id) { entered.resolve(); await release.promise } } })
  try {
    const finishing = f.finish(f.id)
    await entered.promise
    const sending = hidden()
    expect(sending).toMatchObject([{ status: 'dispatching' }])
    // News that needs Watcher arrives while the wake-up is being sent: it waits for the next one and changes nothing.
    worker.status = 'error'; worker.lastTurn = { id: 'later-turn', status: 'failed' }
    f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
    // The batch must finish while dispatch is held. Draining the pump here would wait for release below.
    await clock.advance(3_000, () => f.service.wakes.drained())
    expect(hidden()).toEqual(sending)
    release.resolve(); await finishing
  } finally { release.resolve() }
  // Refused: the news that came is news the send did not carry, so the next goes with it. Refused again, nothing new: it waits.
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  expect(refused.count).toBe(2)
  const asked = f.workspace.adapters.codex.execute as unknown as { mock: { calls: [{ type: string; watcherNews?: string }][] } }
  expect(asked.mock.calls.map(([command]) => command).filter(command => command.watcherNews).at(-1)!.watcherNews).toContain('turn failed')
  await advanceNews(f, clock, 7_000)
  expect(refused.count).toBe(2)
  expect(hidden()).toEqual([])
}, 60_000)

it('never makes a wake-up no one is shown of a thread’s own facts, and sends them with news that needs Watcher', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  await f.finish(f.id)
  const master = f.workspace.registry.byThread(f.id)!.sessionId
  const sends = () => f.workspace.adapters.codex.commands.filter(command => command.type === 'send' && command.threadId === master && command.watcherNews)
  // The worker's working copy moves again and again while its turn runs: no wake-up is made, and nothing is saved for it.
  for (let n = 1; n <= 3; n++) {
    f.service.checkpointObserved({ threadId: started.target.threadId, checkpointId: randomUUID(), observedAt: new Date(clock.now()).toISOString(), availability: 'available', changedFiles: n })
    await advanceNews(f, clock, 1_500)
  }
  expect(queued(f).filter(item => item.threadId === f.id)).toEqual([])
  expect(sends()).toHaveLength(0)
  f.native(started.target.threadId).requests = [{ id: 'card', kind: 'question', text: 'Synthetic question', options: [] }]
  f.workspace.adapters.codex.emit()
  await drainWorkspace([f.workspace.host])
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  await vi.waitFor(() => expect(sends()).toHaveLength(1), { timeout: 15_000 })
}, 40_000)

it('publishes nothing for a wake-up no one is shown', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), { hidden } = await heldQuestion(f, clock)
  const news = hidden()[0]!.news!.find(item => 'events' in item)!
  if (!('events' in news)) throw new Error('Expected Watcher news')
  await followupStoreOf(f.control).removeWakeUp(hidden()[0]!.id)
  const drainSilent = async () => {
    await drainWorkspace([f.workspace.host])
    await f.service.wakes.drained()
    await f.control.followupsSettled()
  }
  await drainSilent()
  let published = 0
  const off = f.control.subscribe(() => { published++ })
  try {
    // Watcher's news is saved as its hidden wake-up, and nothing any window or phone shows changed.
    await f.control.deliverWakeUp(f.id, news, { tool: false })
    await drainSilent()
    expect(hidden()).toHaveLength(1)
    expect(published).toBe(0)
    // A second is refused while it is there.
    await expect(f.control.deliverWakeUp(f.id, news, { tool: false })).rejects.toThrow('Watcher already has news on its way.')
    // A follow-up of the user's own is shown, and is published.
    await f.control.commandShell({ type: 'queue-followup', threadId: f.id, draftId: randomUUID(), text: 'Synthetic user follow-up' })
    expect(published).toBeGreaterThan(0)
  } finally { off() }
})

it('lets a hidden wake-up whose send is unknown go, and tells its news afresh rather than losing it', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  f.native(started.target.threadId).requests = [{ id: 'held-card', kind: 'question', text: 'Synthetic question', options: [] }]
  f.workspace.adapters.codex.emit()
  await drainWorkspace([f.workspace.host])
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  await vi.waitFor(() => expect(waitingNews(f)).toContain('waits on the user to answer'), { timeout: 15_000 })
  // Its send began and Sotto cannot say whether it landed: no outbox entry and no echo are left to reconcile it.
  const store = followupStoreOf(f.control), unknown = queued(f).find(item => item.threadId === f.id && item.wakeUp)!
  await store.claim(unknown.id); await store.settle(unknown.id, 'uncertain', 'Synthetic unknown send')
  await f.finish(f.id)
  // It is never sent twice; the question it named, still open, is told in a wake-up of its own.
  await vi.waitFor(() => expect(queued(f).some(item => item.id === unknown.id)).toBe(false), { timeout: 15_000 })
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  const master = f.workspace.registry.byThread(f.id)!.sessionId
  await vi.waitFor(() => expect(f.workspace.adapters.codex.commands.some(command => command.type === 'send' && command.threadId === master
    && command.watcherNews?.includes('waits on the user to answer'))).toBe(true), { timeout: 15_000 })
}, 40_000)

/**
 * Resolves when the provider hears Watcher's wake-up. The fake provider acknowledges a send when the turn it starts
 * ends, so until the test ends that turn, the wake-up is heard and not yet acknowledged.
 */
function heardWakeUp(f: Awaited<ReturnType<typeof fixture>>, master: string): Promise<void> {
  const execute = f.workspace.adapters.codex.execute.bind(f.workspace.adapters.codex), heard = deferred<void>()
  vi.spyOn(f.workspace.adapters.codex, 'execute').mockImplementation(async command => {
    if (command.type === 'send' && command.threadId === master && command.watcherNews) heard.resolve()
    return execute(command)
  })
  return heard.promise
}
it('never sends a thread’s own facts alone after a pull request’s wake-up they changed under was acknowledged (finding 1)', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  f.service.pullRequestObserved({ ...pullRequestNews(f, started.target.threadId).read, observedAt: new Date(clock.now()).toISOString() })
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  await vi.waitFor(() => expect(waitingEvidence(f)).toBe(true), { timeout: 15_000 })
  const master = f.workspace.registry.byThread(f.id)!.sessionId
  const told = () => f.workspace.adapters.codex.commands.filter(command => command.type === 'send' && command.threadId === master && command.watcherNews)
  const moves = async (count: number) => {
    for (let n = 0; n < count; n++) {
      f.service.checkpointObserved({ threadId: started.target.threadId, checkpointId: randomUUID(), observedAt: new Date(clock.now()).toISOString(), availability: 'available', changedFiles: n + 2 })
      await advanceNews(f, clock, 500)
    }
  }
  await f.control.commandShell({ type: 'observe-threads', threadIds: [f.id] })
  const heard = heardWakeUp(f, master)
  await f.finish(f.id); await heard
  expect(told()).toHaveLength(1)
  // The worker's working copy moves after the provider heard the wake-up and before it is acknowledged, as Watcher's turn ends.
  await moves(2)
  await f.finish(f.id)
  // It keeps moving while the worker works. None of it wakes Watcher by itself.
  await moves(4)
  await advanceNews(f, clock, 5_000)
  expect(told()).toHaveLength(1)
}, 40_000)

it('loses no news that came while a wake-up was sent when saving its acknowledgement fails (finding 3)', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  const worker = f.native(started.target.threadId)
  worker.status = 'idle'; worker.lastTurn = { id: 'first-turn', status: 'completed' }
  f.workspace.adapters.codex.emit()
  await drainWorkspace([f.workspace.host])
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  await vi.waitFor(() => expect(waitingNews(f)).toContain('foreground turn finished'), { timeout: 15_000 })
  const master = f.workspace.registry.byThread(f.id)!.sessionId
  const inner = (followupStoreOf(f.control) as unknown as { store: { write: (value: unknown) => Promise<void> } }).store
  const write = inner.write.bind(inner)
  let failNext = false
  vi.spyOn(inner, 'write').mockImplementation(async value => { if (failNext) { failNext = false; throw new Error('Synthetic disk failure') } return write(value) })
  // Sotto reads Watcher's conversation, so its send names the message it follows as the provider has it.
  await f.control.commandShell({ type: 'observe-threads', threadIds: [f.id] })
  const entered = deferred<void>(), release = deferred<void>()
  f.workspace.host.setCheckpointHooks({ isBlocked: async () => false, beforeTurn: async id => { if (id === f.id) { entered.resolve(); await release.promise } } })
  try {
    const finishing = f.finish(f.id)
    await entered.promise
    // GitHub reads the worker's pull request while the wake-up is being sent, and the save that records the send then fails once.
    f.service.pullRequestObserved({ ...pullRequestNews(f, started.target.threadId).read, observedAt: new Date(clock.now()).toISOString() })
    // Finish the news batch without awaiting the dispatch that this checkpoint still holds.
    await clock.advance(3_000, () => f.service.wakes.drained())
    expect(storedFollowups(f.control).some(item => item.threadId === f.id && item.wakeUp && item.status === 'dispatching')).toBe(true)
    failNext = true
    release.resolve(); await finishing
  } finally { release.resolve() }
  // Watcher's turn on that wake-up ends; the pull request's news, which it did not carry, goes next.
  await advanceNews(f, clock, 0)
  await vi.waitFor(() => expect(storedFollowups(f.control).some(item => item.threadId === f.id && item.wakeUp && item.status === 'dispatching')).toBe(false))
  await f.finish(f.id)
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  await vi.waitFor(() => expect(f.workspace.adapters.codex.commands.some(command => command.type === 'send' && command.threadId === master
    && command.watcherNews?.includes('Pull request #5: checks failed on its newest commit.'))).toBe(true), { timeout: 20_000 })
}, 40_000)

it('withdraws answered worker news while retaining the user queue before a busy master wake-up', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  const native = f.workspace.adapters.codex.state.threads.find(thread => thread.id === f.workspace.registry.byThread(started.target.threadId)!.sessionId)!
  native.requests = [{ id: 'answer-before-delivery', kind: 'permission', text: 'private args', options: [] }]
  f.workspace.adapters.codex.emit()
  await drainWorkspace([f.workspace.host])
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  await vi.waitFor(() => expect(waitingNews(f)).toContain('waits on the user to answer'), { timeout: 15_000 })
  await f.control.commandShell({ type: 'queue-followup', threadId: f.id, draftId: randomUUID(), text: 'User continuation first' })
  const items = queued(f).filter(item => item.threadId === f.id)
  expect(items[0]!.text).toBe('User continuation first'); expect(items.at(-1)!.wakeUp).toBe(true)
  // The user's own follow-up shows; Sotto's wake-up behind it does not.
  expect(f.control.shell().followups!.filter(item => item.threadId === f.id).map(item => item.text)).toEqual(['User continuation first'])
  native.requests = []; f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  await vi.waitFor(() => expect(waitingNews(f) ?? '').not.toContain('waits on the user to answer'))
  expect(f.control.shell().followups!.some(item => item.text === 'User continuation first')).toBe(true)
})

it('starts Watcher’s news afresh after a restart: wake-ups an earlier build saved go, and what is still true is told anew', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), { started } = await heldQuestion(f, clock)
  const saved = queued(f).find(item => item.threadId === f.id && item.wakeUp)!
  const question = saved.news!.flatMap(news => 'events' in news ? news.events : [])
  expect(f.control.watcherRecords.copy().wakeEventIds).toEqual(expect.arrayContaining(question.map(event => event.id)))
  f.service.close(); f.control.dispose(); await f.control.closed()
  // An earlier build saved two for this Watcher, without what this one keeps beside them: one whose send was unknown, with
  // the news in its words, and one waiting behind it.
  const path = join(f.root, 'followups.json'), file = JSON.parse(await readFile(path, 'utf8')) as { items: Record<string, unknown>[] }
  const finish = { ...question[0]!, id: randomUUID(), kind: 'turn-finished', turnId: 'synthetic-earlier-turn' }
  file.items = file.items.flatMap(item => item.id !== saved.id ? [item] : [
    { ...item, status: 'uncertain', commandId: randomUUID(), messageId: randomUUID(), text: watcherNewsText(saved.news![0] as Parameters<typeof watcherNewsText>[0]) },
    { ...item, id: randomUUID(), draftId: randomUUID(), news: [{ ...saved.news![0], events: [finish] }] }])
  await writeFile(path, JSON.stringify(file))
  const restored = f.create(), service = new WatcherService({ ordinaryBatch: SHORT_BATCH, now: clock.now, schedule: clock.schedule, directory: f.root, control: restored, host: f.workspace.host, historyEnabled: () => true })
  f.workspace.host.useWatcherTools(new WatcherToolServer(service))
  cleanups.push(async () => { service.close(); restored.dispose(); await restored.closed() })
  // They leave the queue only once their news is saved as untold, so a crash in between leaves them to be observed afresh.
  const drop = vi.spyOn(FollowupStore.prototype, 'dropWatcherNews'), beforeDrop: string[][] = []
  drop.mockImplementation(async function (this: FollowupStore, word) { beforeDrop.push(await savedTold(f.root)); drop.mockRestore(); return this.dropWatcherNews(word) })
  await restored.start(); await restored.commandShell({ type: 'connect', provider: 'codex' }); await service.recover()
  expect(beforeDrop).toHaveLength(1)
  expect(beforeDrop[0]).not.toContain(question[0]!.id)
  // Both are gone, and so is the record that their news was told.
  expect(storedFollowups(restored).filter(item => item.threadId === f.id)).toEqual([])
  expect(restored.watcherRecords.copy().wakeEventIds ?? []).not.toEqual(expect.arrayContaining([question[0]!.id]))
  expect(restored.watcherRecords.copy().wakeEventIds ?? []).not.toContain(finish.id)
  // The question is still open, so it is observed afresh and reaches Watcher once it rests.
  await restored.commandShell({ type: 'refresh', provider: 'codex' })
  const native = f.native(f.id); native.status = 'idle'; native.lastTurn = { id: randomUUID(), status: 'completed' }
  f.workspace.adapters.codex.emit(); await restored.commandShell({ type: 'refresh', provider: 'codex' })
  await clock.advance(SHORT_BATCH.maxMs, async () => { await service.wakes.drained(); await restored.followupsSettled() })
  const master = f.workspace.registry.byThread(f.id)!.sessionId
  await vi.waitFor(() => expect(f.workspace.adapters.codex.commands.some(command => command.type === 'send' && command.threadId === master
    && command.watcherNews?.includes('waits on the user to answer'))).toBe(true), { timeout: 20_000 })
  void started
}, 40_000)

it('reads Watcher’s turn from one copy of its thread, and records it once that copy holds it (#1249)', async () => {
  const f = await fixture()
  const live = f.control.watcherSnapshot(), latest = f.control.watcherRecords.copy().promptTurns!.at(-1)!
  // A turn of Watcher's the record has not named yet, in the snapshot the pass is handed.
  const turnId = randomUUID()
  const turned = { ...live, threads: live.threads.map(thread => thread.id === f.id ? { ...thread, status: 'running' as const, lastTurn: { id: turnId, status: 'running' as const } } : thread) }
  // The coordinator's own copy does not hold Watcher's thread for the moment: the pass refuses nothing and records nothing.
  const elsewhere = vi.spyOn(f.control, 'watcherSnapshot').mockReturnValue({ ...live, threads: live.threads.filter(thread => thread.id !== f.id) })
  try { expect(() => f.service.observe(turned, new Set())).not.toThrow() } finally { elsewhere.mockRestore() }
  expect(f.control.watcherRecords.copy().promptTurns!.find(turn => turn.id === latest.id)!.nativeTurnId).not.toBe(turnId)
  // Once it holds the thread again, the next pass records the turn.
  const held = vi.spyOn(f.control, 'watcherSnapshot').mockReturnValue(turned)
  try { f.service.observe(turned, new Set()) } finally { held.mockRestore() }
  expect(f.control.watcherRecords.copy().promptTurns!.find(turn => turn.id === latest.id)!.nativeTurnId).toBe(turnId)
})

it('waits while this computer has no host ID, refusing nothing, and does what it waited on once the ID is back (#1129)', async () => {
  const f = await fixture(), started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  const worker = started.target.threadId, watch = () => f.control.watcherRecords.copy().watches!.find(item => item.target.threadId === worker)!
  expect(f.service.watchedThreadIds()).toContain(worker)
  const rooms: unknown[] = [], unsubscribe = f.service.subscribe(() => { rooms.push(f.service.state()) })
  const observed = vi.spyOn(f.workspace.host, 'observeThreads')
  // Registered after Watcher's own listener, so each broadcast it counts has already reached Watcher's.
  let broadcasts = 0
  const counting = f.control.subscribe(() => { broadcasts++ })
  // The coordinator as it is while Sotto starts: no host ID, and a snapshot that names none.
  const live = f.control.watcherSnapshot(), userMessageId = randomUUID()
  const noHost = vi.spyOn(f.control, 'hostId').mockReturnValue(undefined)
  const noSnapshotHost = vi.spyOn(f.control, 'watcherSnapshot').mockReturnValue({ ...live, hostId: undefined })
  try {
    // What the snapshot subscriber, the coordinator's observe and the news timers ask of Watcher.
    expect(() => f.service.observe({ ...live, hostId: undefined }, new Set())).not.toThrow()
    expect(f.service.watchedThreadIds()).toEqual([])
    expect(() => f.control.refreshWatcherObservation()).not.toThrow()
    expect(f.service.phoneSnapshot().threads.some(thread => thread.id === worker)).toBe(true)
    // The user writes in the watched thread meanwhile, and the coordinator takes the snapshot and publishes it.
    const native = f.native(worker)
    native.messages.push({ id: userMessageId, role: 'user', text: 'Synthetic native user prompt', createdAt: new Date().toISOString() })
    native.status = 'running'; native.lastTurn = { id: randomUUID(), status: 'running' }
    f.workspace.adapters.codex.emit()
    const before = broadcasts
    expect((await f.control.commandShell({ type: 'refresh', provider: 'codex' })).error).toBeNull()
    await vi.waitFor(() => expect(broadcasts).toBeGreaterThan(before))
    // Watcher heard both and waited: no room yet, and the user's message is not yet a takeover.
    expect(rooms).toHaveLength(0)
    expect(watch()).toMatchObject({ pausedByUserMessageId: null })
    expect(watch().lastUserMessageId).not.toBe(userMessageId)
  } finally { noHost.mockRestore(); noSnapshotHost.mockRestore(); counting() }
  const calls = observed.mock.calls.length
  // The ID is back: the next snapshot's pass pauses the watch for the user's message, the room hears it, and the
  // watched thread is observed again.
  expect((await f.control.commandShell({ type: 'refresh', provider: 'codex' })).error).toBeNull()
  expect(watch()).toMatchObject({ pausedByUserMessageId: userMessageId, lastUserMessageId: userMessageId })
  await vi.waitFor(() => expect(rooms.length).toBeGreaterThan(0))
  expect(f.service.watchedThreadIds()).toContain(worker)
  expect(observed.mock.calls.slice(calls).some(([ids]) => ids.includes(worker))).toBe(true)
  unsubscribe(); observed.mockRestore()
})

it('keeps Watcher’s waiting news queued and a stopped thread’s queue held while this computer has no host ID (#1129)', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), { started, hidden } = await heldQuestion(f, clock)
  const worker = started.target.threadId
  // As while Sotto starts: no host ID, and a snapshot that names none.
  const hostless = () => {
    const live = f.control.watcherSnapshot()
    const noHost = vi.spyOn(f.control, 'hostId').mockReturnValue(undefined)
    const noSnapshotHost = vi.spyOn(f.control, 'watcherSnapshot').mockReturnValue({ ...live, hostId: undefined })
    return () => { noHost.mockRestore(); noSnapshotHost.mockRestore() }
  }
  // The queue prunes Watcher's waiting news: nothing says it is out of date, so it stays.
  const waiting = hidden().map(item => item.id)
  expect(waiting).toHaveLength(1)
  let restore = hostless()
  try {
    await expect(f.control.pruneWatcherWakeUps()).resolves.toBeUndefined()
    expect(hidden().map(item => item.id)).toEqual(waiting)
  } finally { restore() }
  // The queue asks whether the user's Stop on Watcher holds the thread Watcher started: it still does.
  expect((await f.control.commandShell({ type: 'interrupt', threadId: f.id })).error).toBeNull()
  await vi.waitFor(() => expect(f.service.preserveUserQueue(worker)).toBe(true))
  restore = hostless()
  try { expect(f.service.preserveUserQueue(worker)).toBe(true) } finally { restore() }
})

it('rechecks answered news after checkpoint preparation and before the provider writer', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  const native = f.workspace.adapters.codex.state.threads.find(thread => thread.id === f.workspace.registry.byThread(started.target.threadId)!.sessionId)!
  native.requests = [{ id: 'late-answer', kind: 'question', text: 'private question', options: [] }]
  f.workspace.adapters.codex.emit()
  await drainWorkspace([f.workspace.host])
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  await vi.waitFor(() => expect(waitingNews(f)).toContain('waits on the user to answer'), { timeout: 15_000 })
  const entered = deferred<void>(), release = deferred<void>()
  f.workspace.host.setCheckpointHooks({ isBlocked: async () => false, beforeTurn: async id => { if (id === f.id) { entered.resolve(); await release.promise } } })
  const master = f.workspace.registry.byThread(f.id)!.sessionId
  const before = f.workspace.adapters.codex.commands.filter(command => command.type === 'send' && command.threadId === master).length
  try {
    const finishing = f.finish(f.id)
    await entered.promise
    expect(f.workspace.adapters.codex.commands.filter(command => command.type === 'send' && command.threadId === master)).toHaveLength(before)
    native.requests = []; f.workspace.adapters.codex.emit()
    await vi.waitFor(() => expect(f.control.watcherSnapshot().threads.find(thread => thread.id === started.target.threadId)!.requests).toHaveLength(0))
    release.resolve()
    await finishing
    await vi.waitFor(() => expect(waitingNews(f) ?? '').not.toContain('waits on the user to answer'))
    expect(f.workspace.adapters.codex.commands.filter(command => command.type === 'send' && command.threadId === master).slice(before)
      .some(command => command.type === 'send' && (command.text + (command.watcherNews ?? '')).includes('waits on the user to answer'))).toBe(false)
  } finally { release.resolve() }
})

it.each(['preparation', 'native', 'reconciled'])('refunds a queued prompt after a definite %s failure exactly once', async failure => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  const input = { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'queue', text: 'Synthetic queued failure' }
  expect(await f.call('send_to_thread', input)).toMatchObject({ status: 'ok', limits: { promptCount: 2 } })
  const refresh = f.workspace.host.refreshThread.bind(f.workspace.host)
  const execute = f.workspace.adapters.codex.execute.bind(f.workspace.adapters.codex)
  const spy = failure === 'preparation'
    ? vi.spyOn(f.workspace.host, 'refreshThread').mockImplementation(async (id, purpose) => {
      if (id === first.target.threadId && purpose?.beforeSend) throw new Error('Synthetic preparation failure')
      return refresh(id, purpose)
    })
    : vi.spyOn(f.workspace.adapters.codex, 'execute').mockImplementation(async command => {
      if (command.type === 'send' && command.text === input.text) throw new Error('Synthetic native pre-write failure')
      return execute(command)
    })
  // Recovery must see the stale receipt before any live observation has already refunded it: neither a snapshot nor the
  // queue's own word of the failure reaches Watcher.
  const observation = failure === 'reconciled' ? [vi.spyOn(f.service, 'observe').mockImplementation(() => undefined),
    vi.spyOn(f.service, 'queueFailed').mockImplementation(() => undefined)] : []
  cleanups.push(async () => { for (const spy of observation) spy.mockRestore() })
  await f.finish(first.target.threadId)
  await vi.waitFor(() => expect(f.control.shell().followups?.find(item => item.text === input.text)?.status).toBe('failed'))
  if (failure === 'reconciled') expect(f.service.state().requests[0]!.participants[0]!.promptCount).toBe(2)
  if (failure === 'reconciled') await f.control.watcherRecords.update(record => {
    // Recovery can fence a stale dispatch receipt as uncertain before observing the durable failed queue item.
    record.operations.at(-1)!.deliveryState = 'uncertain'
  })
  for (const spy of observation) spy.mockRestore()
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(f.service.state().receipts.at(-1)?.deliveryState).toBe('failed')
  expect(f.service.state().requests[0]!.participants[0]!.promptCount).toBe(1)
  expect(f.workspace.adapters.codex.commands.some(command => command.type === 'send' && command.text === input.text)).toBe(false)
  // The failed item still waits in the queue, and every snapshot reads it again: that changes nothing, so the record stays
  // the same object and Watcher's pass is not run again for it.
  const kept = f.control.watcherRecords.view()
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(f.control.watcherRecords.view()).toBe(kept)
  spy.mockRestore()
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(await f.call('send_to_thread', input)).toMatchObject({ status: 'refused', code: 'PROVIDER_UNAVAILABLE' })
  expect(f.service.state().requests[0]!.participants[0]!.promptCount).toBe(1)
  // The failed prompt waits for the user's review and holds the queue, so another queued prompt is refused rather than
  // left behind it for good. Once it is gone from the queue, the queue takes prompts again.
  expect(await f.call('send_to_thread', { ...input, retryKey: randomUUID() })).toMatchObject({ status: 'refused', code: 'THREAD_BUSY', message: queueHold('failed-followups', false) })
  const failed = storedFollowups(f.control).find(item => item.text === input.text)!
  await followupStoreOf(f.control).edit(first.target.threadId, failed.id)
  for (let count = 2; count <= 4; count++) {
    expect(await f.call('send_to_thread', { ...input, retryKey: randomUUID() })).toMatchObject({ status: 'ok', limits: { promptCount: count } })
    await f.finish(first.target.threadId)
  }
  expect(await f.call('send_to_thread', { ...input, retryKey: randomUUID() })).toMatchObject({ status: 'refused', code: 'PROMPT_LIMIT' })
})

it('refunds a definite thrown command failure after the worker exists', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(first.target.threadId)
  vi.spyOn(f.control, 'commandFromWatcher').mockRejectedValueOnce(new Error('Synthetic pre-dispatch failure'))
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'now', text: 'Synthetic failed dispatch' }))
    .toMatchObject({ status: 'refused', code: 'PROVIDER_UNAVAILABLE', receipt: { deliveryState: 'failed' } })
  expect(f.service.state().requests[0]!.participants[0]!.promptCount).toBe(1)
})


it('keeps the roster readable after more than one hundred requests address a worker', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  const latestRequestId = randomUUID()
  await f.control.watcherRecords.update(record => {
    const original = record.requests[0]!
    for (let index = 0; index < 100; index++) {
      const id = index === 99 ? latestRequestId : randomUUID()
      record.requests.push({ ...original, id, rootUserMessageId: randomUUID(), state: 'closed', closedAt: original.createdAt,
        participants: original.participants.map(item => ({ ...item, requestId: id, state: index === 99 ? 'taken-over' : 'relinquished',
          ...(index === 99 ? { takeover: { reason: 'user-send', at: original.createdAt } } : {}) })) })
    }
  })
  const result = await f.call('list_threads', { includeSettled: true, detail: 'full' })
  expect(result.status).toBe('ok')
  if (result.status !== 'ok' || !('rows' in result)) throw new Error('roster refused')
  const row = result.rows.find(item => item.target.threadId === first.target.threadId)! as Extract<(typeof result.rows)[number], { participation: unknown }>
  expect(row.participation).toHaveLength(100)
  expect(row.participation.at(-1)).toMatchObject({ requestId: latestRequestId, state: 'taken-over', takeover: { reason: 'user-send' } })
  expect(f.control.watcherRecords.copy().requests).toHaveLength(101)
})


it.each([
  { delivery: 'now' }, { delivery: 'queue' }, { delivery: 'steer' },
])('refuses $delivery to a settled participant before admission', async ({ delivery }) => {
  const f = await fixture(), first = await f.call('start_thread', f.start()), second = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first) || second.status !== 'ok') throw new Error('start refused')
  await f.finish(first.target.threadId)
  expect(await f.call('settle_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target })).toMatchObject({ status: 'ok' })
  expect(f.service.state().requests[0]).toMatchObject({ state: 'active', participants: [
    { target: first.target, state: 'relinquished', promptCount: 1 }, { state: 'participating', promptCount: 1 },
  ] })
  const record = f.control.watcherRecords.copy(), commands = f.workspace.adapters.codex.commands.length
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target,
    delivery, text: 'Synthetic send after settle' })).toMatchObject({ status: 'refused', code: 'REQUEST_NOT_ACTIVE',
    message: 'Watcher settled this participation. It will not send another prompt for this request.' })
  expect(f.control.watcherRecords.copy()).toEqual(record)
  expect(f.workspace.adapters.codex.commands).toHaveLength(commands)
})

it('returns a settle receipt on retry after its request closes without reviving it', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  await f.finish(first.target.threadId)
  await f.finish(f.id)
  const input = { requestId: f.requestId, retryKey: randomUUID(), target: first.target }
  const result = await f.call('settle_thread', input)
  expect(result).toMatchObject({ status: 'ok', receipt: { deliveryState: 'accepted' } })
  expect(f.service.state().requests[0]!.state).toBe('closed')
  const commands = f.workspace.adapters.codex.commands.length
  const record = f.control.watcherRecords.copy()
  expect(await f.call('settle_thread', input)).toMatchObject({ status: 'ok', receipt: 'receipt' in result ? result.receipt : undefined, state: { settled: true } })
  expect(await f.call('stop_thread', input)).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })
  expect(await f.call('settle_thread', { ...input, retryKey: randomUUID() })).toMatchObject({ status: 'refused', code: 'REQUEST_NOT_ACTIVE' })
  expect(f.workspace.adapters.codex.commands).toHaveLength(commands)
  expect(f.control.watcherRecords.copy()).toEqual(record)
})

it.each(['sequential', 'parallel'])('settles many user threads in one Watcher turn, %s, and closes the request when the turn ends (#1254)', async order => {
  const f = await fixture(), targets: { hostId: string, threadId: string }[] = []
  for (let index = 0; index < 4; index++) {
    await f.control.commandShell({ type: 'create-thread', projectId: f.project.id, title: `Synthetic idle review ${index}`, modelId: f.model.id })
    const threadId = f.control.shell().activeThreadId!
    await f.control.commandShell({ type: 'manual-send', threadId, draftId: randomUUID(), text: 'Synthetic review work' })
    await f.finish(threadId)
    targets.push({ hostId: f.control.hostId()!, threadId })
  }
  expect(f.control.watcherSnapshot().threads.find(thread => thread.id === f.id)!.status).toBe('running')
  const settle = (target: (typeof targets)[number]) => f.call('settle_thread', { requestId: f.requestId, retryKey: randomUUID(), target })
  // The last settle always comes after the others have been accepted, while Watcher's turn still runs.
  const first = targets.slice(0, -1)
  const results = order === 'parallel' ? await Promise.all(first.map(settle)) : await first.reduce<Promise<unknown[]>>(
    async (done, target) => [...await done, await settle(target)], Promise.resolve([]))
  results.push(await settle(targets.at(-1)!))
  for (const result of results) expect(result).toMatchObject({ status: 'ok', receipt: { deliveryState: 'accepted' } })
  expect(f.service.state().requests[0]).toMatchObject({ state: 'active', participants: targets.map(target => ({ target, state: 'relinquished' })) })
  await f.finish(f.id)
  await vi.waitFor(() => expect(f.service.state().requests[0]!.state).toBe('closed'))
})

it('closes a settled request once Watcher\'s running turn answers another request (#1254)', async () => {
  const f = await fixture()
  await f.control.commandShell({ type: 'create-thread', projectId: f.project.id, title: 'Synthetic idle review', modelId: f.model.id })
  const threadId = f.control.shell().activeThreadId!
  await f.control.commandShell({ type: 'manual-send', threadId, draftId: randomUUID(), text: 'Synthetic review work' })
  await f.finish(threadId)
  expect(await f.call('settle_thread', { requestId: f.requestId, retryKey: randomUUID(), target: { hostId: f.control.hostId()!, threadId } })).toMatchObject({ status: 'ok' })
  expect(f.service.state().requests[0]).toMatchObject({ id: f.requestId, state: 'active' })
  // Watcher's turn ends and the user's next message starts another request before any pass sees Watcher idle.
  const observe = vi.spyOn(f.service, 'observe').mockImplementation(() => undefined)
  await f.finish(f.id)
  expect((await f.control.commandShell({ type: 'manual-send', threadId: f.id, draftId: randomUUID(), text: 'Synthetic next request' })).error).toBeNull()
  observe.mockRestore()
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(f.control.watcherSnapshot().threads.find(thread => thread.id === f.id)!.status).toBe('running')
  await vi.waitFor(() => expect(f.service.state().requests.find(item => item.id === f.requestId)!.state).toBe('closed'))
  expect(f.service.state().requests.find(item => item.id !== f.requestId)).toMatchObject({ state: 'active' })
})


it('keeps working-copy choices and base refs in the same snapshot across pages', async () => {
  const f = await fixture()
  const options = vi.spyOn(f.workspace.host, 'workingCopyOptions').mockResolvedValue({ isGit: true, currentBranch: 'main', branches: ['main'],
    worktrees: [{ path: f.project.path, branch: 'main' }] })
  const input = { project: f.start().project, limit: 1 }
  const first = await f.call('list_working_copies', input)
  if (first.status !== 'ok' || !('choices' in first) || !first.nextCursor) throw new Error('missing copy page')
  const second = await f.call('list_working_copies', { ...input, cursor: first.nextCursor })
  expect(second).toMatchObject({ status: 'ok', revision: first.revision, baseRefs: first.baseRefs })
  expect(options).toHaveBeenCalledTimes(1)
})

it.each(['working-copy-as-base', 'base-as-working-copy'])('refuses a %s choice before admission or creation', async role => {
  const f = await fixture()
  vi.spyOn(f.workspace.host, 'workingCopyOptions').mockResolvedValue({ isGit: true, currentBranch: 'main', branches: ['main'],
    worktrees: [{ path: f.project.path, branch: 'main' }] })
  const choices = await f.call('list_working_copies', { project: f.start().project })
  if (choices.status !== 'ok' || !('choices' in choices)) throw new Error('copy read refused')
  const copy = choices.choices.find(item => item.kind === 'existing-worktree')!, base = choices.baseRefs[0]!
  const record = f.control.watcherRecords.copy(), commands = f.workspace.adapters.codex.commands.length
  const selection = [f.control.shell().activeProjectId, f.control.shell().activeThreadId]
  const input = role === 'working-copy-as-base' ? { ...f.start(), sharedReason: 'Synthetic reason the user gave.', baseRefChoiceId: copy.choiceId }
    : { ...f.start(), workingCopy: { kind: 'existing-worktree', choiceId: base.choiceId } }
  expect(await f.call('start_thread', input)).toMatchObject({ status: 'refused', code: 'WORKING_COPY_CHANGED' })
  expect(f.control.watcherRecords.copy()).toEqual(record)
  expect(f.workspace.adapters.codex.commands).toHaveLength(commands)
  expect([f.control.shell().activeProjectId, f.control.shell().activeThreadId]).toEqual(selection)
})

it('passes a valid branch choice to creation and retains it in the receipt', async () => {
  const f = await fixture()
  await initializeGitRepository(f.project.path)
  const choices = await f.call('list_working_copies', { project: f.start().project })
  if (choices.status !== 'ok' || !('baseRefs' in choices)) throw new Error('copy read refused')
  const base = choices.baseRefs.find(item => item.name === 'main')!
  const create = vi.spyOn(f.control, 'commandFromWatcher')
  expect(await f.call('start_thread', { ...f.start(), sharedReason: 'Synthetic reason the user gave.', baseRefChoiceId: base.choiceId }))
    .toMatchObject({ status: 'ok', effectiveChoices: { baseRefChoiceId: base.choiceId }, sharedReason: 'Synthetic reason the user gave.' })
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: 'create-thread', baseBranch: 'main' }), expect.anything())
  create.mockRestore()
})

// #2235: Watcher's threads start in their own new worktree in a Git project, and the shared checkout needs a reason.
it('starts a thread in a new worktree in a Git project unless Watcher gives a reason to share the checkout', async () => {
  const f = await fixture()
  await initializeGitRepository(f.project.path)
  const create = vi.spyOn(f.control, 'commandFromWatcher')
  const { workingCopy: _named, ...unnamed } = f.start(); void _named
  const started = await f.call('start_thread', unnamed)
  expect(started).toMatchObject({ status: 'ok', effectiveChoices: { workingCopy: { kind: 'new-worktree' } } })
  expect(started).not.toHaveProperty('sharedReason')
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: 'create-thread', workingCopy: 'independent' }), expect.anything())
  // Shared without a reason is refused before anything is admitted.
  const record = f.control.watcherRecords.copy()
  expect(await f.call('start_thread', f.start())).toMatchObject({ status: 'refused', code: 'INVALID_INPUT', message: expect.stringContaining('give sharedReason') })
  expect(f.control.watcherRecords.copy()).toEqual(record)
  // A reason alone starts it on the shared checkout, and the result gives the reason back for Watcher's reply.
  const reason = 'The user asked for this research thread on the shared checkout.'
  expect(await f.call('start_thread', { ...unnamed, retryKey: randomUUID(), sharedReason: reason }))
    .toMatchObject({ status: 'ok', effectiveChoices: { workingCopy: { kind: 'shared' } }, sharedReason: reason })
  expect(create.mock.calls.filter(([command]) => command.type === 'create-thread').at(-1)?.[0]).toMatchObject({ workingCopy: 'shared' })
  // A reason beside another working copy explains nothing, so the result leaves it out.
  const named = await f.call('start_thread', { ...f.start(), workingCopy: { kind: 'new-worktree' }, sharedReason: reason })
  expect(named).toMatchObject({ status: 'ok', effectiveChoices: { workingCopy: { kind: 'new-worktree' } } })
  expect(named).not.toHaveProperty('sharedReason')
  create.mockRestore()
})

it('treats the project’s own checkout as the shared checkout, and starts nothing shared it cannot tell is safe', async () => {
  const f = await fixture()
  await initializeGitRepository(f.project.path)
  const choices = await f.call('list_working_copies', { project: f.start().project })
  if (choices.status !== 'ok' || !('choices' in choices)) throw new Error('copy read refused')
  const own = choices.choices.find(item => item.kind === 'existing-worktree')!
  const { workingCopy: _named, ...unnamed } = f.start(); void _named
  expect(await f.call('start_thread', { ...unnamed, workingCopy: { kind: 'existing-worktree', choiceId: own.choiceId } }))
    .toMatchObject({ status: 'refused', code: 'INVALID_INPUT', message: expect.stringContaining('give sharedReason') })
  const reason = 'The user asked for this one on the checkout itself.'
  const started = await f.call('start_thread', { ...unnamed, workingCopy: { kind: 'existing-worktree', choiceId: own.choiceId }, sharedReason: reason })
  expect(started).toMatchObject({ status: 'ok', sharedReason: reason })
  // read_operation gives the reason back too, as for a start whose answer came too late for its client.
  if (started.status !== 'ok' || !('receipt' in started)) throw new Error('start refused')
  expect(await f.call('read_operation', { operationId: started.receipt.operationId })).toMatchObject({ status: 'ok', sharedReason: reason })
  // When Sotto cannot tell whether the project is Git, the shared checkout is refused without a reason.
  vi.spyOn(f.workspace.host, 'workingCopyOptions').mockRejectedValue(new Error('synthetic-git-unreadable'))
  expect(await f.call('start_thread', f.start())).toMatchObject({ status: 'refused', code: 'PROVIDER_UNAVAILABLE', retryable: true })
})

it('answers a retry of a start that named no working copy as it was first answered, even once the project has Git', async () => {
  const f = await fixture()
  const { workingCopy: _named, ...unnamed } = f.start(); void _named
  const first = await f.call('start_thread', unnamed)
  expect(first).toMatchObject({ status: 'ok', sharedReason: WATCHER_NOT_GIT_REASON })
  await initializeGitRepository(f.project.path)
  const again = await f.call('start_thread', unnamed)
  expect(again).toMatchObject({ status: 'ok', sharedReason: WATCHER_NOT_GIT_REASON })
  if (first.status !== 'ok' || again.status !== 'ok' || !('receipt' in first) || !('receipt' in again)) throw new Error('start refused')
  expect(again.receipt.operationId).toBe(first.receipt.operationId)
})

it('starts a thread in the folder of a project that is not a Git repository, and says why', async () => {
  const f = await fixture()
  const { workingCopy: _named, ...unnamed } = f.start(); void _named
  expect(await f.call('start_thread', unnamed)).toMatchObject({ status: 'ok', effectiveChoices: { workingCopy: { kind: 'shared' } }, sharedReason: WATCHER_NOT_GIT_REASON })
  expect(await f.call('start_thread', f.start())).toMatchObject({ status: 'ok', sharedReason: WATCHER_NOT_GIT_REASON })
})

it.each(['expiry', 'eviction'])('refuses obsolete working-copy choices after snapshot %s before admission', async expiry => {
  const f = await fixture()
  vi.spyOn(f.workspace.host, 'workingCopyOptions').mockResolvedValue({ isGit: true, currentBranch: 'main', branches: ['main'],
    worktrees: [{ path: f.project.path, branch: 'main' }] })
  const first = await f.call('list_working_copies', { project: f.start().project })
  if (first.status !== 'ok' || !('choices' in first)) throw new Error('copy read refused')
  const choice = first.choices.find(item => item.kind === 'existing-worktree')!
  const clock = expiry === 'expiry' ? vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001) : undefined
  try {
    if (expiry === 'eviction') for (let index = 0; index < 16; index++) await f.call('list_working_copies', { project: f.start().project })
    const record = f.control.watcherRecords.copy(), selected = f.control.shell().activeThreadId
    expect(await f.call('start_thread', { ...f.start(), workingCopy: { kind: 'existing-worktree', choiceId: choice.choiceId } }))
      .toMatchObject({ status: 'refused', code: 'WORKING_COPY_CHANGED' })
    expect(await f.call('start_thread', { ...f.start(), sharedReason: 'Synthetic reason the user gave.', baseRefChoiceId: first.baseRefs[0]!.choiceId }))
      .toMatchObject({ status: 'refused', code: 'WORKING_COPY_CHANGED' })
    expect(f.control.watcherRecords.copy()).toEqual(record)
    expect(f.control.shell().activeThreadId).toBe(selected)
  } finally { clock?.mockRestore() }
})


it.each(['manual-send', 'queue-followup'] as const)('keeps the Watcher request context on an image %s at the provider boundary', async type => {
  const f = await fixture()
  f.workspace.adapters.codex.state.models[0]!.supportsImages = true
  f.workspace.adapters.codex.emit()
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  const image = await f.control.stageAttachment({ name: 'Synthetic.png', mimeType: 'image/png', bytes: PIXEL_PNG })
  const selected = f.control.shell().activeThreadId
  if (type === 'manual-send') await f.finish(f.id)
  const result = await f.control.commandShell({ type, threadId: f.id, draftId: randomUUID(), text: 'Synthetic image instruction', attachments: [image] })
  expect(result.error).toBeNull()
  if (type === 'queue-followup') await f.finish(f.id)
  await vi.waitFor(() => expect(f.workspace.adapters.codex.images).toHaveLength(1))
  const sent = f.workspace.adapters.codex.commands.findLast(command => command.type === 'send' && command.attachments?.length)
  if (!sent || sent.type !== 'send') throw new Error('image not sent')
  expect(sent.text).toBe('Synthetic image instruction')
  expect(sent.watcherRequestNote).toContain(`Sotto Watcher request: ${f.service.state().requests.at(-1)!.id}`)
  expect(sent.watcherRequestNote).toContain(`Local host: ${f.control.hostId()}`)
  expect(sent.watcherRequestNote).not.toContain(f.project.id)
  expect(sent.attachments?.[0]?.id).toBe(image.id)
  expect(Buffer.from(f.workspace.adapters.codex.images[0]!)).toEqual(PIXEL_PNG)
  expect(f.control.shell().activeThreadId).toBe(selected)
  expect(f.service.state().requests).toHaveLength(type === 'manual-send' ? 2 : 1)
})

it('carries the news that rides in the note with the user’s next message to Watcher, and tells it once (#2226)', async () => {
  const f = await fixture(), started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  const { read } = pullRequestNews(f, started.target.threadId)
  // Comments moving wake no one: they wait for the next real wake, which the user's own message is.
  f.service.pullRequestObserved({ ...read, checks: 'pending', remarks: 'comments:1' })
  f.service.pullRequestObserved({ ...read, checks: 'pending', remarks: 'comments:2', observedAt: new Date(Date.now() + 1).toISOString() })
  await f.service.wakes.drained()
  expect(f.service.wakes.untoldAttention(started.target).size).toBe(1)
  await f.finish(f.id)
  const result = await f.control.commandShell({ type: 'manual-send', threadId: f.id, draftId: randomUUID(), text: 'Synthetic instruction' })
  expect(result.error).toBeNull()
  const master = f.workspace.registry.byThread(f.id)!.sessionId
  const mine = () => f.workspace.adapters.codex.commands.findLast(command => command.type === 'send' && command.threadId === master && command.text === 'Synthetic instruction')
  await vi.waitFor(() => expect(mine()).toBeDefined())
  const sent = mine()
  if (!sent || sent.type !== 'send') throw new Error('not sent')
  expect(sent.watcherRequestNote).toContain(`Sotto Watcher request: ${f.service.state().requests.at(-1)!.id}`)
  expect(sent.watcherRequestNote).toContain('Pull request #5: its comments or reviews changed; read them on GitHub.')
  expect(sent.watcherNews).toBeUndefined()
  // Told with the message: no wake-up carries it again.
  await vi.waitFor(() => expect(f.service.wakes.untoldAttention(started.target).size).toBe(0))
})

it.each(['grok', 'codex'] as const)('moves a follow-up’s display proof to the message a %s retry is sent as', async provider => {
  const f = await fixture(), draftId = randomUUID(), stale = { originalLength: 3, wireDigest: 'a'.repeat(64) }
  await f.control.watcherRecords.update(record => {
    record.current!.provider = provider
    record.requests.find(item => item.id === f.requestId)!.userFollowups = [{ draftId, messageId: 'first-message', displayPrompt: stale }]
  })
  const sent = f.service.beforeDispatch({ type: 'send', commandId: randomUUID(), threadId: f.id, messageId: 'retried-message', text: 'Synthetic retry' }, draftId)
  expect(sent).toMatchObject({ text: 'Synthetic retry', watcherRequestNote: watcherRequestNote(f.requestId, f.control.hostId()!) })
  const request = f.control.watcherRecords.copy().requests.find(item => item.id === f.requestId)!
  const followup = request.userFollowups!.find(item => item.draftId === draftId)!
  expect(followup.messageId).toBe('retried-message')
  // Grok records no proof, so its retried message is found by provenance and its request line comes off;
  // Codex records the retried message's own proof. Neither keeps the first message's.
  if (provider === 'grok') {
    expect(followup).not.toHaveProperty('displayPrompt')
    const owner = watcherMessageRequests([request])(f.id, 'retried-message')
    expect(owner).toEqual({ requestId: f.requestId, hostId: f.control.hostId() })
    expect(watcherTextAsTyped(`Synthetic retry${watcherRequestLine(watcherRequestNote(f.requestId, f.control.hostId()!))}`, owner!)).toBe('Synthetic retry')
  } else expect(followup.displayPrompt).toEqual(watcherDisplayPrompt('Synthetic retry', 'Synthetic retry'))
})

it('sends Watcher the user’s words as typed, with its request in the note beside them and no project list', async () => {
  const f = await fixture()
  const session = f.workspace.registry.byThread(f.id)!.sessionId
  const sends = () => f.workspace.adapters.codex.commands.filter(command => command.type === 'send' && command.threadId === session)
  const projectIds = [...f.control.shell().host.projects, ...f.control.watcherSnapshot().projects].map(project => project.id)
  const first = sends()[0]
  if (first?.type !== 'send') throw new Error('Watcher was not sent the user request')
  // What the provider receives as the user's message is what the user typed: nothing of Sotto's and no project IDs.
  expect(first.text).toBe('Synthetic Watcher user request')
  for (const id of projectIds) expect(first.text).not.toContain(id)
  // The routing travels beside it, and names no project either.
  expect(first.watcherRequestNote).toBe(watcherRequestNote(f.requestId, f.control.hostId()!))
  for (const id of projectIds) expect(first.watcherRequestNote).not.toContain(id)
  // The desktop shows the message as typed.
  await f.control.commandShell({ type: 'observe-threads', threadIds: [f.id] })
  await vi.waitFor(() => expect(f.control.threadDetail(f.id)!.messages.filter(message => message.role === 'user').map(message => message.text))
    .toEqual(['Synthetic Watcher user request']))
  // The request the note names still reaches Watcher's tools.
  expect(await f.call('start_thread', f.start())).toMatchObject({ status: 'ok' })
  const worker = f.workspace.adapters.codex.commands.findLast(command => command.type === 'send' && command.threadId !== session)
  expect(worker).toMatchObject({ type: 'send', text: f.start().firstPrompt })
  expect(worker).not.toHaveProperty('watcherRequestNote')
  // A later instruction starts its own request and carries its own note.
  await f.finish(f.id)
  expect((await f.control.commandShell({ type: 'manual-send', threadId: f.id, draftId: randomUUID(), text: 'Synthetic later instruction' })).error).toBeNull()
  const later = f.service.state().requests.at(-1)!
  expect(later.id).not.toBe(f.requestId)
  expect(sends().at(-1)).toMatchObject({ text: 'Synthetic later instruction', watcherRequestNote: watcherRequestNote(later.id, f.control.hostId()!) })
})

it('shows Watcher’s request messages without the line Sotto added, and leaves what the user typed', async () => {
  const f = await fixture(), hostId = f.control.hostId()!
  const native = f.workspace.adapters.codex.state.threads.find(row => row.id === f.workspace.registry.byThread(f.id)!.sessionId)!
  const send = async (text: string) => {
    await f.finish(f.id)
    expect((await f.control.commandShell({ type: 'manual-send', threadId: f.id, draftId: randomUUID(), text })).error).toBeNull()
    return f.service.state().requests.at(-1)!
  }
  const first = f.service.state().requests.find(request => request.id === f.requestId)!
  // A message saved before the request note, with the footer main appended for its own request.
  const typed = 'Synthetic older instruction\n\nwith a second paragraph'
  const footer = `\n\n[Sotto Watcher request: ${first.id}. Local host: ${hostId}. Use this requestId for sotto_threads mutations. `
    + `Known project IDs: ${f.project.id}, native:claude:project:${randomUUID()}. Call list_projects for choices.]`
  native.messages.find(message => message.id === first.rootUserMessageId)!.text = typed + footer
  // A message as Grok Build is sent it, with the request line for its own request.
  const grok = await send('Synthetic Grok instruction')
  native.messages.find(message => message.id === grok.rootUserMessageId)!.text = `Synthetic Grok instruction${watcherRequestLine(watcherRequestNote(grok.id, hostId))}`
  // A user who types an example note, or a lookalike, keeps every word of it.
  const example = `Explain this example:${watcherRequestLine(watcherRequestNote(randomUUID(), hostId))}`
  const exampleRequest = await send(example)
  const lookalike = 'Synthetic [Sotto Watcher request: typed by the user.]'
  const lookalikeRequest = await send(lookalike)
  // Messages saved before display proofs, and Grok Build's (whose sends record none), carry no proof.
  await f.control.watcherRecords.update(record => { for (const request of record.requests) if (request.id === first.id || request.id === grok.id) delete request.displayPrompt })
  native.messages.push({ id: 'older-reply', role: 'assistant', text: `Synthetic reply quoting${footer}`, createdAt: new Date().toISOString() })
  native.status = 'idle'
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  await f.control.commandShell({ type: 'observe-threads', threadIds: [f.id] })
  const shown = (id: string) => f.control.threadDetail(f.id)!.messages.find(message => message.id === id)?.text
  await vi.waitFor(() => expect(shown(first.rootUserMessageId)).toBe(typed))
  expect(shown(grok.rootUserMessageId)).toBe('Synthetic Grok instruction')
  expect(shown(exampleRequest.rootUserMessageId)).toBe(example)
  expect(shown(lookalikeRequest.rootUserMessageId)).toBe(lookalike)
  expect(shown('older-reply')).toBe(`Synthetic reply quoting${footer}`)
  // The provider's own history keeps what it was sent; only what the user sees changes.
  expect(native.messages.find(message => message.id === first.rootUserMessageId)!.text).toBe(typed + footer)
})


it('keeps the newest messages in an oversized initial read and the oldest prefix in a forward read', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  const historyEpoch = randomUUID(), createdAt = new Date().toISOString()
  vi.spyOn(f.workspace.host, 'watcherRead').mockResolvedValue({ availability: 'available', historyEpoch, hasMore: false, earlierAvailable: false, activities: [],
    messages: Array.from({ length: 50 }, (_, position) => ({ position,
      message: { id: randomUUID(), role: 'assistant', text: 'x'.repeat(2_000), createdAt } })) })
  const initial = await f.call('read_thread', { target: first.target })
  if (initial.status !== 'ok' || !('messages' in initial)) throw new Error('initial read refused')
  expect(initial.lastPosition).toBe(49)
  expect(initial.firstPosition).toBeGreaterThan(0)
  expect(initial.messages.map(item => item.position)).toEqual(Array.from({ length: initial.messages.length }, (_, index) => initial.firstPosition! + index))
  expect(initial).toMatchObject({ nextPosition: null, earlierAvailable: true, truncated: true })
  expect(Buffer.byteLength(JSON.stringify(initial))).toBeLessThanOrEqual(64 * 1_024)
  const forward = await f.call('read_thread', { target: first.target, position: { historyEpoch, afterPosition: -1 } })
  if (forward.status !== 'ok' || !('messages' in forward)) throw new Error('forward read refused')
  expect(forward.firstPosition).toBe(0)
  expect(forward.lastPosition).toBeLessThan(49)
  expect(forward.messages.map(item => item.position)).toEqual(Array.from({ length: forward.messages.length }, (_, index) => index))
  expect(forward).toMatchObject({ nextPosition: forward.lastPosition, earlierAvailable: false, truncated: true })
  expect(Buffer.byteLength(JSON.stringify(forward))).toBeLessThanOrEqual(64 * 1_024)
})


it('marks a read of a working watched thread that gives nothing its last read did not, and only that (#1552)', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  const historyEpoch = randomUUID(), createdAt = new Date().toISOString()
  const history = (texts: string[]) => ({ availability: 'available' as const, historyEpoch, hasMore: false, earlierAvailable: false, activities: [],
    messages: texts.map((text, position) => ({ position, message: { id: `${historyEpoch}-${position}`, role: 'assistant' as const, text, createdAt } })) })
  const read = vi.spyOn(f.workspace.host, 'watcherRead').mockResolvedValue(history(['Synthetic progress']))
  // The thread's turn runs, or it rests with background work, as the snapshot says.
  let status: 'running' | 'idle' = 'running', backgroundWork = false
  const real = f.control.watcherSnapshot.bind(f.control)
  vi.spyOn(f.control, 'watcherSnapshot').mockImplementation(() => {
    const snapshot = real()
    return { ...snapshot, threads: snapshot.threads.map(thread => thread.id !== first.target.threadId ? thread : { ...thread, status,
      backgroundWork: backgroundWork ? [{ id: randomUUID(), type: 'command' as const, label: 'Synthetic suite', startedAt: createdAt }] : [] }) }
  })
  const initial = await f.call('read_thread', { target: first.target })
  if (initial.status !== 'ok' || !('messages' in initial)) throw new Error('initial read refused')
  expect(initial).not.toHaveProperty('unchangedSince')
  // Read again with nothing new, as a Watcher checking whether the thread has finished does: still whole, and marked.
  expect(await f.call('read_thread', { target: first.target, limit: 10 })).toMatchObject({ status: 'ok', messages: [{ text: 'Synthetic progress' }], unchangedSince: initial.observedAt })
  status = 'idle'; backgroundWork = true
  expect(await f.call('read_thread', { target: first.target })).toMatchObject({ unchangedSince: initial.observedAt })
  // A thread at rest with nothing running sends no news, so a read of it is never told to wait for some.
  backgroundWork = false
  expect(await f.call('read_thread', { target: first.target })).not.toHaveProperty('unchangedSince')
  status = 'running'
  read.mockResolvedValue(history(['Synthetic progress', 'Synthetic finish']))
  const changed = await f.call('read_thread', { target: first.target })
  if (changed.status !== 'ok' || !('messages' in changed)) throw new Error('changed read refused')
  expect(changed).not.toHaveProperty('unchangedSince')
  expect(await f.call('read_thread', { target: first.target })).toMatchObject({ unchangedSince: changed.observedAt })
  // A read answered too late for its client to hear is not counted as given.
  let release!: () => void
  read.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(history(['Synthetic progress', 'Synthetic finish', 'Synthetic late'])) }))
  const late = f.service.startCall(f.id, 'read_thread', { target: first.target }, { waitMs: 20 })
  expect(await late.answer).toMatchObject({ status: 'refused' })
  release(); await late.settled
  read.mockResolvedValue(history(['Synthetic progress', 'Synthetic finish', 'Synthetic late']))
  expect(await f.call('read_thread', { target: first.target })).not.toHaveProperty('unchangedSince')
  // A thread no longer watched sends no news either.
  expect(await f.call('unwatch_thread', { target: first.target })).toMatchObject({ status: 'ok' })
  expect(await f.call('read_thread', { target: first.target })).not.toHaveProperty('unchangedSince')
})

it('sums up in each read only the pull requests merged since the last, and lists open ones by what GitHub said (#1147)', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  const historyEpoch = randomUUID(), createdAt = new Date().toISOString()
  vi.spyOn(f.workspace.host, 'watcherRead').mockResolvedValue({ availability: 'available', historyEpoch, hasMore: false, earlierAvailable: false, activities: [],
    messages: [{ position: 0, message: { id: `${historyEpoch}-0`, role: 'assistant' as const, text: 'Synthetic progress', createdAt } }] })
  const url = (n: number) => `https://github.com/synthetic/project/pull/${n}`
  // Each link still says open, as it was made; GitHub's reads say otherwise.
  const links = [1, 2, 3].map(n => ({ number: n, url: url(n), title: `Synthetic ${n}`, state: 'open' as const, draft: false, source: 'created' as const, linkedAt: createdAt }))
  const real = f.control.watcherSnapshot.bind(f.control)
  vi.spyOn(f.control, 'watcherSnapshot').mockImplementation(() => {
    const snapshot = real()
    return { ...snapshot, threads: snapshot.threads.map(thread => thread.id === first.target.threadId ? { ...thread, pullRequests: links } : thread) }
  })
  const github = (n: number, state: 'open' | 'merged') => f.service.pullRequestObserved({ url: url(n), head: `head-${n}`, observedAt: new Date().toISOString(),
    availability: 'available', state, checks: 'unknown' })
  github(1, 'merged'); github(2, 'open'); github(3, 'open')
  const read = async () => await f.call('read_thread', { target: first.target }) as Record<string, unknown>
  // The first read counts what was merged before it; the news told each merge as it came.
  expect(await read()).toMatchObject({ status: 'ok', mergedPullRequests: 1, pullRequests: [{ number: 2, state: 'open' }, { number: 3, state: 'open' }] })
  github(2, 'merged')
  expect(await read()).toMatchObject({ mergedPullRequests: 1, pullRequests: [{ number: 2, state: 'merged' }, { number: 3, state: 'open' }] })
  const again = await read()
  expect(again).toMatchObject({ mergedPullRequests: 2, pullRequests: [{ number: 3, state: 'open' }] })
  const roster = await f.call('list_threads', {}) as { rows: Record<string, unknown>[] }
  expect(roster.rows.find(row => (row.target as { threadId: string }).threadId === first.target.threadId))
    .toMatchObject({ pullRequests: [{ number: 3, state: 'open' }], mergedPullRequests: 2 })
})

it.each(['list_threads', 'list_projects', 'list_working_copies'] as const)('restarts an expired %s page using the returned restart cursor', async name => {
  const f = await fixture()
  if (name === 'list_projects') {
    const path = join(f.root, 'other-project')
    expect((await f.control.commandShell({ type: 'create-project', path, title: 'Other synthetic project', provider: 'codex' })).error).toBeNull()
  }
  if (name === 'list_working_copies') vi.spyOn(f.workspace.host, 'workingCopyOptions').mockResolvedValue({ isGit: true, currentBranch: 'main', branches: ['main'], worktrees: [] })
  const input = { limit: 1, ...(name === 'list_working_copies' ? { project: f.start().project } : name === 'list_threads' ? { includeSettled: true } : {}) }
  const first = await f.call(name, input)
  if (first.status !== 'ok' || !('nextCursor' in first) || !first.nextCursor) throw new Error('missing list page')
  const selected = f.control.shell().activeThreadId, clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001)
  try {
    const expired = await f.call(name, { ...input, cursor: first.nextCursor })
    expect(expired).toMatchObject({ status: 'refused', code: 'CURSOR_EXPIRED', restartCursor: expect.any(String) })
    if (expired.status !== 'refused' || !expired.restartCursor) throw new Error('missing restart cursor')
    expect(await f.call(name, { ...input, cursor: expired.restartCursor })).toMatchObject({ status: 'ok' })
    expect(f.control.shell().activeThreadId).toBe(selected)
  } finally { clock.mockRestore() }
})


it('keeps news and checkpoint evidence of a worker Watcher stopped, and lets its wake-up go once the stopped turn ends', async () => {
  const f = await fixture(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start refused')
  expect(await f.call('stop_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target })).toMatchObject({ status: 'ok' })
  await f.finish(first.target.threadId)
  const checkpointId = randomUUID()
  f.service.checkpointObserved({ threadId: first.target.threadId, checkpointId, observedAt: new Date().toISOString(),
    availability: 'available', changedFiles: 1 })
  await f.service.wakes.drained()
  const watched = f.service.state().watchedThreads.find(item => item.target.threadId === first.target.threadId)!
  expect(watched.participation[0]).toMatchObject({ state: 'participating', promptCount: 1 })
  expect(watched.participation[0]).not.toHaveProperty('automationStopped')
  expect(watched.evidence).toEqual(expect.arrayContaining([expect.objectContaining({ source: 'checkpoint', checkpointId, changedFiles: 1 })]))
  expect(f.service.watchedThreadIds()).toContain(first.target.threadId)
  expect(f.service.state().news?.some(item => item.target.threadId === first.target.threadId)).toBe(true)
  await f.control.deliverWakeUp(first.target.threadId, { pullRequest: { url: 'https://github.com/synthetic/project/pull/4', number: 4, title: 'Synthetic pull request' },
    startedBy: 'user', head: null, ended: null, changes: [{ kind: 'checks-passed', count: 1, required: true }] }, { tool: false })
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  await vi.waitFor(() => expect(f.workspace.adapters.codex.commands.filter(item => item.type === 'send' && item.text.includes('pull/4'))).toHaveLength(1))
  expect(f.workspace.adapters.codex.commands.filter(item => item.type === 'answer')).toHaveLength(0)
})

/**
 * Changes a thread on the coordinator's copy at once. Its thread records are the workspace's publication, frozen
 * (ADR-0016, October 22), so the record is replaced in the copy's own thread list rather than written into.
 */
function reshow(f: Awaited<ReturnType<typeof fixture>>, threadId: string, change: (thread: AgentThread) => AgentThread): void {
  // The coordinator's host snapshot is replaced, never written into (#925): it finds a thread by an index of its list, and
  // a host snapshot it did not make itself from the workspace's changes has the next change taken in whole, so the
  // workspace's next publication says what the thread is, as every publication did.
  const inside = f.control as unknown as { state: { host: AgentHostSnapshot } }
  inside.state.host = { ...inside.state.host, threads: inside.state.host.threads.map(thread => thread.id === threadId ? change(thread) : thread) }
}
const showLinks = (f: Awaited<ReturnType<typeof fixture>>, threadId: string, links: NonNullable<AgentThread['pullRequests']>): void =>
  reshow(f, threadId, thread => ({ ...thread, pullRequests: links }))

/** A worker's linked pull request and GitHub's read of its checks: news that wakes Watcher on its own. */
function pullRequestNews(f: Awaited<ReturnType<typeof fixture>>, threadId: string) {
  const url = 'https://github.com/synthetic/project/pull/5'
  const links = [{ url, number: 5, title: 'Synthetic pull request', state: 'open' as const, draft: false, source: 'linked' as const, linkedAt: new Date().toISOString() }]
  // The workspace's record holds a thread's links, so a later snapshot keeps them; the coordinator's copy shows them now.
  // Marked as the workspace marks every thread it changes (#925), so its next publication reads the record again.
  const host = f.workspace.host as unknown as { state: { snapshot: { threads: { id: string; pullRequests?: typeof links }[] } }; touch(id: string): void }
  host.state.snapshot.threads.find(thread => thread.id === threadId)!.pullRequests = structuredClone(links)
  host.touch(threadId)
  showLinks(f, threadId, links)
  return { url, read: { url, head: 'synthetic-head', observedAt: new Date().toISOString(), availability: 'available' as const, checks: 'failed' as const, checkCount: 1 } }
}

it.each(['workspace-settled', 'archived', 'missing-hooks', 'disconnected'] as const)('holds pull request news for a %s master and queues it after recovery', async unavailable => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  const target = f.service.state().current!.target
  expect(f.control.canDeliverWatcherNews(target)).toBe(true) // Busy is queueable.
  expect(f.control.canDeliverWatcherNews({ ...target, hostId: randomUUID() })).toBe(false)
  if (unavailable === 'workspace-settled') reshow(f, f.id, master => ({ ...master, workspaceSettledAt: new Date(clock.now()).toISOString() }))
  if (unavailable === 'archived') reshow(f, f.id, master => ({ ...master, archivedAt: new Date(clock.now()).toISOString() }))
  if (unavailable === 'missing-hooks') f.control.useWatcher(f.service)()
  if (unavailable === 'disconnected') f.control.watcherSnapshot().connected = false
  expect(f.control.canDeliverWatcherNews(target)).toBe(false)
  const deliver = vi.spyOn(f.control, 'deliverWakeUp')
  f.service.pullRequestObserved({ ...pullRequestNews(f, started.target.threadId).read, observedAt: new Date(clock.now()).toISOString() })
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  expect(deliver).not.toHaveBeenCalled()
  reshow(f, f.id, master => { const recovered = { ...master }; delete recovered.workspaceSettledAt; delete recovered.archivedAt; return recovered })
  if (unavailable === 'disconnected') f.control.watcherSnapshot().connected = true
  if (unavailable === 'missing-hooks') f.control.useWatcher(f.service)
  f.service.wakes.observe()
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  await vi.waitFor(() => expect(waitingNews(f)).toBeDefined(), { timeout: 15_000 })
  expect(deliver).toHaveBeenCalledTimes(1)
  await f.service.wakes.drained()
  const saved = deliver.mock.calls[0]![1]
  if (!('source' in saved) || saved.source !== 'watcher') throw new Error('Expected Watcher news')
  expect(saved.events.some(event => event.kind === 'evidence-changed')).toBe(true)
  expect(f.control.watcherRecords.copy().wakeEventIds).toEqual(saved.events.map(event => event.id))
  expect(f.workspace.adapters.codex.commands.filter(command => command.type === 'answer')).toHaveLength(0)
})

it('tells pull request news again when the thread’s own facts change while its wake-up is being sent', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  f.service.pullRequestObserved({ ...pullRequestNews(f, started.target.threadId).read, observedAt: new Date(clock.now()).toISOString() })
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  await vi.waitFor(() => expect(waitingEvidence(f)).toBe(true), { timeout: 15_000 })
  await f.service.wakes.drained()
  const entered = deferred<void>(), release = deferred<void>()
  f.workspace.host.setCheckpointHooks({ isBlocked: async () => false, beforeTurn: async id => { if (id === f.id) { entered.resolve(); await release.promise } } })
  const master = f.workspace.registry.byThread(f.id)!.sessionId
  const told = () => f.workspace.adapters.codex.commands.filter(command => command.type === 'send' && command.threadId === master
    && command.watcherNews?.includes('Pull request #5: checks failed on its newest commit.'))
  try {
    const finishing = f.finish(f.id)
    await entered.promise
    // The wake-up is claimed when the worker's working copy moves: the news it carries names evidence that is no longer current.
    expect(queued(f).find(item => item.threadId === f.id && item.wakeUp)).toMatchObject({ status: 'dispatching' })
    f.service.checkpointObserved({ threadId: started.target.threadId, checkpointId: randomUUID(), observedAt: new Date(clock.now()).toISOString(), availability: 'available', changedFiles: 3 })
    await f.service.wakes.drained()
    release.resolve()
    await finishing
    await advanceNews(f, clock, SHORT_BATCH.maxMs)
    // The stale copy is withdrawn at the writer, and the pull request's news still reaches Watcher, as it stands now.
    await vi.waitFor(() => expect(told()).not.toHaveLength(0), { timeout: 10_000 })
  } finally { release.resolve() }
}, 30_000)

it('keeps durably waiting pull request news through Watcher recovery and same-fact replay', async () => {
  const clock = new ManualScheduler(), f = await fixture(true, { clock }), started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  const { read } = pullRequestNews(f, started.target.threadId)
  f.service.pullRequestObserved({ ...read, observedAt: new Date(clock.now()).toISOString() })
  await advanceNews(f, clock, SHORT_BATCH.maxMs)
  await vi.waitFor(() => expect(waitingEvidence(f)).toBe(true), { timeout: 15_000 })
  await f.service.wakes.drained()
  const waiting = queued(f).find(item => item.threadId === f.id && item.wakeUp)!, news = waitingNews(f)
  const ids = f.control.watcherRecords.copy().wakeEventIds
  f.service.close()
  const restarted = new WatcherService({ ordinaryBatch: SHORT_BATCH, now: clock.now, schedule: clock.schedule, directory: f.root, control: f.control, host: f.workspace.host,
    historyEnabled: () => true })
  cleanups.push(async () => restarted.close())
  await restarted.recover(); await restarted.wakes.drained()
  expect(queued(f).find(item => item.id === waiting.id) && waitingNews(f)).toBe(news)
  restarted.pullRequestObserved({ ...read, observedAt: new Date(clock.now()).toISOString() }); await restarted.wakes.drained()
  expect(queued(f).find(item => item.id === waiting.id) && waitingNews(f)).toBe(news)
  expect(f.control.watcherRecords.copy().wakeEventIds).toEqual(ids)
  expect(f.workspace.adapters.codex.commands.filter(command => command.type === 'answer')).toHaveLength(0)
})

/** A kept list's words, without the IDs and times Sotto keeps beside them. */
const texts = (lines: readonly { text: string }[] | undefined) => lines?.map(line => line.text)

// #1189: Watcher's state, kept through compaction, and compacting its conversation when it grows.
it('keeps the decisions, rules and issues Watcher gives, list by list, and reads them back with what each watched thread waits on', async () => {
  const f = await fixture()
  const started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  const kept = watcherToolSchemas.keep_state.output.parse(await f.call('keep_state', { decisions: ['Merge #1186 once CI is green?'], rules: ['Full test suites run in CI, not on the laptop.'] }))
  if (kept.status !== 'ok') throw new Error('keep refused')
  // keep_state gives back only what it changed (#2231); read_state gives the whole state.
  expect(kept).toEqual({ status: 'ok', changed: [{ list: 'decisions', id: 'd1', change: 'added', text: 'Merge #1186 once CI is green?' },
    { list: 'rules', id: 'r2', change: 'added', text: 'Full test suites run in CI, not on the laptop.' }],
  counts: { decisions: { open: 1, closed: 0 }, rules: { open: 1, closed: 0 }, issues: { open: 0, closed: 0 } } })
  // A list left out stays as it was.
  await f.call('keep_state', { issues: ['#1189 Watcher: auto-compact its conversation'] })
  const read = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (read.status !== 'ok') throw new Error('read refused')
  expect(read.compactAtTokens).toBe(250_000)
  expect([texts(read.kept.decisions), texts(read.kept.rules), texts(read.kept.issues)]).toEqual([['Merge #1186 once CI is green?'],
    ['Full test suites run in CI, not on the laptop.'], ['#1189 Watcher: auto-compact its conversation']])
  expect(read.watching).toContainEqual(expect.objectContaining({ target: started.target, waitsOn: expect.any(String) }))
  expect(texts(f.service.state().state?.kept.rules)).toEqual(['Full test suites run in CI, not on the laptop.'])
  // With Keep local history on, the kept words are saved beside the control record.
  expect(await readFile(join(f.root, 'watcher-state.json'), 'utf8')).toContain('Full test suites run in CI')
})

it('says a watched thread waits on the card of a thread it delegated to, as list_threads does', async () => {
  const f = await fixture()
  const started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  const real = f.control.watcherSnapshot.bind(f.control)
  vi.spyOn(f.control, 'watcherSnapshot').mockImplementation(() => {
    const snapshot = real(), parent = snapshot.threads.find(thread => thread.id === started.target.threadId)!
    return { ...snapshot, threads: [...snapshot.threads, { ...structuredClone(parent), id: 'synthetic-delegated', title: 'Delegated', delegatedBy: parent.id, status: 'idle',
      requests: [{ id: 'card', kind: 'permission', text: 'synthetic private command', options: [] }] }] }
  })
  const read = await f.call('read_state', {})
  if (read.status !== 'ok' || !('watching' in read)) throw new Error('read refused')
  expect(read.watching).toContainEqual(expect.objectContaining({ target: started.target, waitsOn: 'The user’s answer to a permission request in a thread it delegated to.' }))
  expect(JSON.stringify(read)).not.toContain('synthetic private command')
})

// #1274: read_state works out what changes from live data, and flags kept notes that name what is over.
it('gives the merge queue and each watched thread’s open pull requests from live data, and flags kept notes that name what is over', async () => {
  const f = await fixture()
  const first = await f.call('start_thread', f.start()), second = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first) || second.status !== 'ok' || !('target' in second)) throw new Error('start refused')
  // A thread the user put aside, under a title of its own.
  const aside = randomUUID()
  expect((await f.control.commandShell({ type: 'create-thread', threadId: aside, projectId: f.project.id, modelId: f.model.id,
    title: 'Synthetic release notes', runtimeMode: 'approval-required', workingCopy: 'shared' })).error).toBeNull()
  const pr = (number: number, state: 'open' | 'merged', draft = false) => ({ url: `https://github.com/synthetic/project/pull/${number}`, number,
    title: 'Synthetic pull request', state, draft, source: 'linked' as const, linkedAt: new Date().toISOString() })
  const link = (threadId: string, links: ReturnType<typeof pr>[]) => {
    const host = f.workspace.host as unknown as { state: { snapshot: { threads: { id: string; pullRequests?: typeof links }[] } }; touch(id: string): void }
    host.state.snapshot.threads.find(thread => thread.id === threadId)!.pullRequests = structuredClone(links)
    host.touch(threadId)
    showLinks(f, threadId, links)
  }
  link(first.target.threadId, [pr(5, 'open'), pr(6, 'open', true), pr(8, 'open')])
  link(second.target.threadId, [pr(7, 'open')])
  link(aside, [pr(4, 'merged')])
  const passed = (number: number, observedAt: string) => f.service.pullRequestObserved({ url: `https://github.com/synthetic/project/pull/${number}`,
    head: `synthetic-head-${number}`, observedAt, availability: 'available', checks: 'passed', checkCount: 1, state: 'open' })
  const ready = (threadId: string, number: number, observedAt: string) =>
    (f.service as unknown as { wakes: { evidence: { noteReady(t: WatcherThreadTarget, url: string, head: string, at: string): void } } })
      .wakes.evidence.noteReady({ hostId: f.control.hostId()!, threadId }, `https://github.com/synthetic/project/pull/${number}`, `synthetic-head-${number}`, observedAt)
  const observed = Date.now()
  passed(7, new Date(observed - 2_000).toISOString()); passed(5, new Date(observed - 1_000).toISOString()); passed(6, new Date(observed - 3_000).toISOString())
  passed(8, new Date(observed - 5 * 60_000 - 1_000).toISOString())
  const beforeReady = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (beforeReady.status !== 'ok') throw new Error('read refused')
  expect(beforeReady.mergeQueue).toEqual([])
  expect(beforeReady.watching.find(row => row.target.threadId === first.target.threadId)?.pullRequests).toEqual(
    expect.arrayContaining([expect.objectContaining({ number: 5, checks: 'passed' })]))
  ready(second.target.threadId, 7, new Date(observed - 2_000).toISOString())
  ready(first.target.threadId, 5, new Date(observed - 1_000).toISOString())
  ready(first.target.threadId, 6, new Date(observed - 3_000).toISOString())
  ready(first.target.threadId, 8, new Date(observed - 5 * 60_000 - 1_000).toISOString())
  await f.call('keep_state', { decisions: ['Merge #4 once CI is green?', 'Merge #5 after #7?'], rules: ['Leave Synthetic release notes to the user.'] })
  const read = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (read.status !== 'ok') throw new Error('read refused')
  // The stale pass and draft are not queued; the ready passes go in the order they joined.
  expect(read.mergeQueue.map(item => [item.target.threadId, item.pullRequest.number])).toEqual([[second.target.threadId, 7], [first.target.threadId, 5]])
  expect(read.watching.find(row => row.target.threadId === first.target.threadId)?.pullRequests).toEqual([
    expect.objectContaining({ number: 5, state: 'open', checks: 'passed' }), expect.objectContaining({ number: 6, state: 'open', checks: 'passed' }),
    expect.objectContaining({ number: 8, state: 'open', checks: 'passed', stale: true })])
  expect(read.staleNotes).toEqual([
    { list: 'decisions', id: 'd1', reasons: ['pr-merged: #4'] },
    { list: 'rules', id: 'r3', reasons: ['unwatched-thread: Synthetic release notes'] },
  ])
  // This fixture leaves Settle without asking at its default, on, and read_state says so.
  expect(read).toMatchObject({ settleWithoutAsking: true })
  expect(read).not.toHaveProperty('pendingSettles')
  // The kept words are as Watcher gave them: the flags sit beside them and change nothing kept.
  expect(texts(read.kept.decisions)).toEqual(['Merge #4 once CI is green?', 'Merge #5 after #7?'])
})

// #2229: a GO MERGE is checked against the merge train and the base branch before it goes, and goes past them only with
// Watcher's reason, which its receipt carries for the user.
it('refuses a GO MERGE while another train pull request runs its checks or main is red, and sends it with a reason the receipt shows', async () => {
  let base: BaseBranchChecks = { branch: 'main', head: 'd'.repeat(40), state: 'passed' }
  const asked: string[] = []
  const f = await fixture(true, { baseBranchChecks: async url => { asked.push(url); return base } })
  const first = await f.call('start_thread', f.start()), second = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first) || second.status !== 'ok' || !('target' in second)) throw new Error('start refused')
  const url = (number: number) => `https://github.com/synthetic/project/pull/${number}`
  const link = (threadId: string, number: number) => {
    const links = [{ url: url(number), number, title: 'Synthetic pull request', state: 'open' as const, draft: false, source: 'linked' as const, linkedAt: new Date().toISOString() }]
    const host = f.workspace.host as unknown as { state: { snapshot: { threads: { id: string; pullRequests?: typeof links }[] } }; touch(id: string): void }
    host.state.snapshot.threads.find(thread => thread.id === threadId)!.pullRequests = structuredClone(links)
    host.touch(threadId)
    showLinks(f, threadId, links)
  }
  await f.finish(first.target.threadId); await f.finish(second.target.threadId)
  link(first.target.threadId, 5); link(second.target.threadId, 7)
  const observed = Date.now(), at = (ago: number) => new Date(observed - ago).toISOString()
  const ready = (target: WatcherThreadTarget, number: number, head: string, observedAt: string) =>
    (f.service as unknown as { wakes: { evidence: { noteReady(t: WatcherThreadTarget, url: string, head: string, at: string): void } } })
      .wakes.evidence.noteReady(target, url(number), head, observedAt)
  f.service.pullRequestObserved({ url: url(5), head: '5'.repeat(40), observedAt: at(3_000), availability: 'available', checks: 'passed', checkCount: 3, state: 'open', requiredPassed: true, pendingChecks: { required: 0, optional: 0 } })
  ready(first.target, 5, '5'.repeat(40), at(3_000))
  // #7 passed and joined the train, then took a push: its required checks run again on the new head.
  f.service.pullRequestObserved({ url: url(7), head: '6'.repeat(40), observedAt: at(2_000), availability: 'available', checks: 'passed', checkCount: 3, state: 'open', requiredPassed: true, pendingChecks: { required: 0, optional: 0 } })
  // A non-READY green PR never holds itself out by checks alone, and GO MERGE on a PR outside the train is refused unless overridden.
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: second.target, delivery: 'now', text: 'GO MERGE #7', goMerge: { pullRequest: url(7) } }))
    .toMatchObject({ status: 'refused', code: 'MERGE_TURN_HELD', message: expect.stringContaining('not in the merge train yet') })
  ready(second.target, 7, '6'.repeat(40), at(2_000))
  f.service.pullRequestObserved({ url: url(7), head: '7'.repeat(40), observedAt: at(1_000), availability: 'available', checks: 'pending', checkCount: 3, state: 'open', requiredPassed: false, pendingChecks: { required: 2, optional: 1 } })
  const read = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (read.status !== 'ok') throw new Error('read refused')
  expect(read.mergeQueue.map(item => [item.pullRequest.number, item.requiredChecks, item.head])).toEqual([[5, 'passed', '5'.repeat(40)], [7, 'running', '7'.repeat(40)]])
  const send = (goMerge?: object, text = 'GO MERGE #5') => f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'now', text, ...goMerge ? { goMerge } : {} })
  // Said without its mark, it never goes unchecked.
  expect(await send()).toMatchObject({ status: 'refused', code: 'INVALID_INPUT', message: expect.stringContaining('Mark it with goMerge') })
  expect(await send(undefined, 'Synthetic note.\nGO MERGE #5 once you are green.')).toMatchObject({ status: 'refused', code: 'INVALID_INPUT' })
  asked.length = 0
  const held = await send({ pullRequest: url(5) })
  expect(held).toMatchObject({ status: 'refused', code: 'MERGE_TURN_HELD' })
  if (held.status !== 'refused') throw new Error('sent')
  expect(held.message).toContain('#7 in “Synthetic worker” has checks running.')
  expect(held.message).toContain('goMerge.overrideReason')
  expect(asked).toEqual([url(5)])
  // Main red holds every merge turn, its own pull request's too.
  base = { ...base, state: 'failed' }
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: second.target, delivery: 'now', text: 'GO MERGE #7', goMerge: { pullRequest: url(7) } }))
    .toMatchObject({ status: 'refused', code: 'MERGE_TURN_HELD', message: expect.stringContaining('main is red: checks failed on its newest commit, dddddddddddd.') })
  // Main's newest commit has no finished checks yet, and the one before it failed (#2431).
  base = { ...base, newest: 'e'.repeat(40) }
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: second.target, delivery: 'now', text: 'GO MERGE #7', goMerge: { pullRequest: url(7) } }))
    .toMatchObject({ status: 'refused', code: 'MERGE_TURN_HELD', message: expect.stringContaining('main is red: checks failed on dddddddddddd, its newest commit whose checks have finished; eeeeeeeeeeee, after it, has none finished yet.') })
  base = { branch: base.branch, head: base.head, state: 'passed' }
  // Stale READY TO MERGE (new head pushed after READY) holds #7 until refreshed or overridden.
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: second.target, delivery: 'now', text: 'GO MERGE #7', goMerge: { pullRequest: url(7) } }))
    .toMatchObject({ status: 'refused', code: 'MERGE_TURN_HELD', message: expect.stringContaining('READY TO MERGE was for 666666666666') })
  // The receipt names the commit it read (#2431): here #5's overridden send below says main passed on its newest commit.
  const reason = 'Zach asked for #5 before the release, and #7 merges main in after it anyway.'
  const retryKey = randomUUID(), call = { requestId: f.requestId, retryKey, target: first.target, delivery: 'now', text: 'GO MERGE #5', goMerge: { pullRequest: url(5), overrideReason: reason } }
  const sent = await f.call('send_to_thread', call)
  expect(sent).toMatchObject({ status: 'ok', goMerge: { held: ['#7 in “Synthetic worker” has checks running.'], overrideReason: reason, note: 'main’s checks passed on its newest commit, dddddddddddd.' } })
  if (sent.status !== 'ok' || !('receipt' in sent)) throw new Error('refused')
  // A retry answers as the send did, and the room carries the reason for its receipt card.
  expect(await f.call('send_to_thread', call)).toEqual(sent)
  expect(f.service.state().receiptOverrides).toEqual([{ operationId: sent.receipt.operationId, running: [{ number: 7, title: 'Synthetic worker' }], reason }])
  // The worker is sent the words alone: the mark is Sotto's.
  await vi.waitFor(() => expect(f.workspace.adapters.codex.commands.some(command => command.type === 'send' && command.text === 'GO MERGE #5')).toBe(true))
  // Once #7 sends READY TO MERGE on its current head and main is green, nothing holds #7's own turn: its running checks are its own.
  ready(second.target, 7, '7'.repeat(40), at(500))
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: second.target, delivery: 'now', text: 'GO MERGE #7', goMerge: { pullRequest: url(7) } }))
    .toMatchObject({ status: 'ok', goMerge: { held: [] } })
  // A send that only mentions GO MERGE is no GO MERGE, and goes as it is.
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'queue', text: 'Do not merge yet. Wait for GO MERGE.' }))
    .toMatchObject({ status: 'ok' })
})

// October 24, 2026: Watcher kept "waiting on you" in its notes and went on saying it after the user answered.
it('works out what waits on the user from live data at each read: open cards and a delegated thread’s card, never a prototype on its own', async () => {
  const f = await fixture()
  const started = await f.call('start_thread', f.start()), other = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started) || other.status !== 'ok' || !('target' in other)) throw new Error('start refused')
  // Watcher noted it in its own words, which say nothing of what is open now.
  await f.call('keep_state', { add: [{ list: 'decisions', text: 'Zach still has to answer the question on the parser thread' }] })
  let open = true
  const real = f.control.watcherSnapshot.bind(f.control)
  vi.spyOn(f.control, 'watcherSnapshot').mockImplementation(() => {
    const snapshot = real()
    if (!open) return snapshot
    const parent = snapshot.threads.find(thread => thread.id === started.target.threadId)!
    return { ...snapshot, threads: [...snapshot.threads.map(thread => thread.id === parent.id ? { ...thread, requests: [{ id: 'question-card', kind: 'question' as const, text: 'synthetic private question', options: [] }] }
      : thread.id === other.target.threadId ? { ...thread, prototypeReady: { source: 'reply:synthetic-reply', pages: [{ token: 't'.repeat(32), kind: 'file' as const, name: 'greeting.html', start: 'greeting.html' }] } } : thread),
    { ...structuredClone(parent), id: 'synthetic-delegated', title: 'Delegated', delegatedBy: parent.id, status: 'idle',
      requests: [{ id: 'permission-card', kind: 'permission', text: 'synthetic private command', options: [] }] },
    // A thread the delegated one delegated in turn: its card is the watched thread's to bring the user too.
    { ...structuredClone(parent), id: 'synthetic-delegated-below', title: 'Delegated below', delegatedBy: 'synthetic-delegated', status: 'idle',
      requests: [{ id: 'question-below', kind: 'question', text: 'synthetic private question below', options: [] }] }] }
  })
  const read = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (read.status !== 'ok') throw new Error('read refused')
  const listed = [
    { target: started.target, title: expect.any(String), waitsFor: 'question', requestCardId: 'question-card' },
    { target: started.target, title: expect.any(String), waitsFor: 'permission', requestCardId: 'permission-card', delegatedThreadId: 'synthetic-delegated' },
    { target: started.target, title: expect.any(String), waitsFor: 'question', requestCardId: 'question-below', delegatedThreadId: 'synthetic-delegated-below' },
  ]
  // A question card's own words come with its row, read only (#2230); a permission request's never do.
  expect(read.waitingOnUser).toEqual([{ ...listed[0], asks: { question: 'synthetic private question', choices: [] } }, listed[1],
    { ...listed[2], asks: { question: 'synthetic private question below', choices: [] } }])
  expect(JSON.stringify(read)).not.toContain('synthetic private command')
  // The owl panel reads the same live list (Zach's pick A), which carries no card's words.
  expect(f.service.state().state?.waitingOnUser).toEqual(listed)
  // A prototype is not on the list (ADR-0108, November 6, 2026): the question card that links it asks the user.
  // The user answers: the next read says nothing waits on them, whatever the notes say.
  open = false
  const after = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (after.status !== 'ok') throw new Error('read refused')
  expect(after.waitingOnUser).toEqual([])
  expect(f.service.state().state?.waitingOnUser).toEqual([])
  expect(texts(after.kept.decisions)).toEqual(['Zach still has to answer the question on the parser thread'])
})

it('lists a card once when the thread holding it is watched and a watched thread above it delegated to it', async () => {
  const f = await fixture()
  const top = await f.call('start_thread', f.start()), middle = await f.call('start_thread', f.start()), below = await f.call('start_thread', f.start())
  if (top.status !== 'ok' || !('target' in top) || middle.status !== 'ok' || !('target' in middle) || below.status !== 'ok' || !('target' in below)) throw new Error('start refused')
  // Watched all three: top delegated to middle and middle to below, as the news tells their cards, as news of top.
  const real = f.control.watcherSnapshot.bind(f.control)
  vi.spyOn(f.control, 'watcherSnapshot').mockImplementation(() => {
    const snapshot = real()
    return { ...snapshot, threads: snapshot.threads.map(thread => thread.id === middle.target.threadId
      ? { ...thread, delegatedBy: top.target.threadId, requests: [{ id: 'middle-card', kind: 'permission' as const, text: 'synthetic', options: [] }] }
      : thread.id === below.target.threadId
        ? { ...thread, delegatedBy: middle.target.threadId, requests: [{ id: 'below-card', kind: 'question' as const, text: 'synthetic', options: [] }] } : thread) }
  })
  const expected = [
    { target: top.target, title: expect.any(String), waitsFor: 'permission', requestCardId: 'middle-card', delegatedThreadId: middle.target.threadId },
    { target: top.target, title: expect.any(String), waitsFor: 'question', requestCardId: 'below-card', delegatedThreadId: below.target.threadId },
  ]
  const read = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (read.status !== 'ok') throw new Error('read refused')
  expect(read.waitingOnUser).toEqual([expected[0], { ...expected[1], asks: { question: 'synthetic', choices: [] } }])
  expect(f.service.state().state?.waitingOnUser).toEqual(expected)
})

it('pages all 130 cards and keeps the recovery reminder through partial and expired reads until the final page', async () => {
  const f = await fixture()
  const started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  const real = f.control.watcherSnapshot.bind(f.control)
  vi.spyOn(f.control, 'watcherSnapshot').mockImplementation(() => {
    const snapshot = real()
    return { ...snapshot, threads: snapshot.threads.map(thread => thread.id === started.target.threadId
      ? { ...thread, requests: Array.from({ length: 130 }, (_, at) => ({ id: `card-${at}`, kind: 'question' as const, text: 'synthetic', options: [] })) } : thread) }
  })
  f.service.beforeDispatch({ type: 'compact-thread', commandId: randomUUID(), threadId: f.id }, undefined)
  const first = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (first.status !== 'ok' || first.nextCursor === null) throw new Error('expected a second page')
  expect(first.waitingOnUser).toHaveLength(100)
  expect(f.service.stateNote()).toContain('call read_state')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001)
  try {
    expect(await f.call('read_state', { cursor: first.nextCursor })).toMatchObject({ status: 'refused', code: 'CURSOR_EXPIRED', restartCursor: 'restart' })
    expect(f.service.stateNote()).toContain('call read_state')
  } finally { clock.mockRestore() }
  const restarted = watcherToolSchemas.read_state.output.parse(await f.call('read_state', { cursor: 'restart' }))
  if (restarted.status !== 'ok' || restarted.nextCursor === null) throw new Error('expected a second page')
  expect(restarted.waitingOnUser).toEqual(first.waitingOnUser)
  expect(f.service.stateNote()).toContain('call read_state')
  const second = watcherToolSchemas.read_state.output.parse(await f.call('read_state', { cursor: restarted.nextCursor }))
  if (second.status !== 'ok') throw new Error('read refused')
  expect(second.nextCursor).toBeNull()
  expect(second.waitingOnUser).toHaveLength(30)
  expect(f.service.stateNote()).toBeUndefined()
  expect([...restarted.waitingOnUser, ...second.waitingOnUser].map(item => item.requestCardId)).toEqual(Array.from({ length: 130 }, (_, at) => `card-${at}`))
})

it('changes kept lines one at a time through keep_state, and refuses plainly when a list is full', async () => {
  const f = await fixture()
  const first = watcherToolSchemas.keep_state.output.parse(await f.call('keep_state', { add: [{ list: 'issues', text: '#1490 composer drops pasted images' },
    { list: 'issues', text: '#1501 widget flicker' }] }))
  if (first.status !== 'ok') throw new Error('keep refused')
  expect(first.changed.map(line => [line.id, line.change, line.text])).toEqual([['i1', 'added', '#1490 composer drops pasted images'], ['i2', 'added', '#1501 widget flicker']])
  const closed = watcherToolSchemas.keep_state.output.parse(await f.call('keep_state', { close: [{ id: 'i1', note: 'done: #1490 fixed by #1509' }] }))
  if (closed.status !== 'ok') throw new Error('keep refused')
  expect(closed).toMatchObject({ changed: [{ list: 'issues', id: 'i1', change: 'closed' }], counts: { issues: { open: 1, closed: 1 } } })
  // read_state gives the closed line until it clears, and flags no closed line.
  const read = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (read.status !== 'ok') throw new Error('read refused')
  expect(read.kept.issues.map(line => line.id)).toEqual(['i1', 'i2'])
  expect(read.kept.issues[0]).toMatchObject({ closedNote: 'done: #1490 fixed by #1509', closedAt: expect.any(String) })
  // openOnly leaves the closed line out.
  const open = watcherToolSchemas.read_state.output.parse(await f.call('read_state', { openOnly: true }))
  if (open.status !== 'ok') throw new Error('read refused')
  expect(open.kept.issues.map(line => line.id)).toEqual(['i2'])
  await f.call('keep_state', { decisions: Array.from({ length: 30 }, (_, at) => `Open question ${at + 1}`) })
  expect(await f.call('keep_state', { add: [{ list: 'decisions', text: 'One more question' }] })).toMatchObject({ status: 'refused', code: 'STATE_FULL',
    message: expect.stringContaining('Close the lines that are done or drop ones no longer needed') })
  expect(await f.call('keep_state', { edit: [{ id: 'r7', text: 'Nothing' }] })).toMatchObject({ status: 'refused', code: 'INVALID_INPUT' })
})

// #2231: every result stays in Watcher's conversation, so keep_state gives only its change and a repeat read_state only what changed.
it('gives a keep_state change in under 1 KB, and a repeat read_state with nothing changed in under 2 KB', async () => {
  const f = await fixture(), threads: WatcherThreadTarget[] = []
  for (let at = 0; at < 4; at++) {
    const started = await f.call('start_thread', f.start())
    if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
    threads.push(started.target)
  }
  // A state as full as the audit found it: every rule the list holds, near the longest a line may be, decisions and issues.
  const long = (kind: string, at: number) => `${kind} ${at + 1}: ${'synthetic words the user said about how threads start, merge and get checked, '.repeat(4)}`.slice(0, 280).trim()
  await f.call('keep_state', { rules: Array.from({ length: WATCHER_KEPT_ITEMS_MAX }, (_, at) => long('Rule', at)),
    decisions: Array.from({ length: 12 }, (_, at) => long('Decision', at)), issues: Array.from({ length: 25 }, (_, at) => long('Issue', at)) })
  await f.call('keep_state', { close: Array.from({ length: 10 }, (_, at) => ({ id: `i${WATCHER_KEPT_ITEMS_MAX + 12 + at + 1}`, note: `done: #${2_000 + at} merged` })) })
  const size = (result: unknown) => Buffer.byteLength(JSON.stringify(result))
  const added = watcherToolSchemas.keep_state.output.parse(await f.call('keep_state', { add: [{ list: 'decisions', text: long('Decision', 12) }] }))
  expect(added).toMatchObject({ status: 'ok', changed: [{ list: 'decisions', id: 'd68', change: 'added' }], counts: { rules: { open: WATCHER_KEPT_ITEMS_MAX, closed: 0 }, issues: { open: 15, closed: 10 } } })
  expect(size(added)).toBeLessThan(1_024)
  const closed = await f.call('keep_state', { close: [{ id: 'd68', note: 'done: the user chose the first' }] })
  expect(size(closed)).toBeLessThan(1_024)

  const whole = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (whole.status !== 'ok' || !whole.changeCursor) throw new Error('read refused')
  expect(size(whole)).toBeGreaterThan(15_000)
  const open = watcherToolSchemas.read_state.output.parse(await f.call('read_state', { openOnly: true, changedSince: whole.changeCursor }))
  if (open.status !== 'ok' || !open.changeCursor) throw new Error('read refused')
  // Only the closed lines left: openOnly names them gone, and gives nothing else again.
  expect(open).toMatchObject({ watching: [], mergeQueue: [], waitingOnUser: [], staleNotes: [], kept: { decisions: [], rules: [], issues: [] },
    gone: { kept: [...Array.from({ length: 10 }, (_, at) => `i${WATCHER_KEPT_ITEMS_MAX + 12 + at + 1}`), 'd68'].sort() } })
  expect(open.unchanged).toMatchObject({ watching: threads.length, kept: WATCHER_KEPT_ITEMS_MAX + 12 + 15 })
  const again = watcherToolSchemas.read_state.output.parse(await f.call('read_state', { openOnly: true, changedSince: open.changeCursor }))
  if (again.status !== 'ok' || !again.changeCursor) throw new Error('read refused')
  expect(again).toMatchObject({ watching: [], kept: { decisions: [], rules: [], issues: [] } })
  expect(again.gone).toEqual({})
  expect(size(again)).toBeLessThan(2_048)

  // One line edited: the next read gives that line and nothing else of the kept state.
  await f.call('keep_state', { edit: [{ id: 'r13', text: 'Rule 1, as the user changed it.' }] })
  const edited = watcherToolSchemas.read_state.output.parse(await f.call('read_state', { openOnly: true, changedSince: again.changeCursor }))
  if (edited.status !== 'ok') throw new Error('read refused')
  expect(edited.kept).toEqual({ decisions: [], rules: [expect.objectContaining({ id: 'r13', text: 'Rule 1, as the user changed it.' })], issues: [], updatedAt: expect.any(String) })

  // A cursor Sotto does not hold gives the whole state, and so does any cursor once Watcher's conversation was compacted.
  const unknown = watcherToolSchemas.read_state.output.parse(await f.call('read_state', { openOnly: true, changedSince: randomUUID() }))
  if (unknown.status !== 'ok' || !unknown.changeCursor) throw new Error('read refused')
  expect(unknown).toMatchObject({ sinceUnknown: true })
  expect(unknown.kept.rules).toHaveLength(WATCHER_KEPT_ITEMS_MAX)
  expect(unknown.watching).toHaveLength(threads.length)
  f.service.beforeDispatch({ type: 'compact-thread', commandId: randomUUID(), threadId: f.id }, undefined)
  const compacted = watcherToolSchemas.read_state.output.parse(await f.call('read_state', { openOnly: true, changedSince: unknown.changeCursor }))
  if (compacted.status !== 'ok') throw new Error('read refused')
  expect(compacted).toMatchObject({ sinceUnknown: true })
  expect(compacted.kept.rules).toHaveLength(WATCHER_KEPT_ITEMS_MAX)
  expect(f.service.stateNote()).toBeUndefined()
})


// #2236: the rules list holds WATCHER_KEPT_RULES_MAX, and a whole read with every rule at its longest stays readable.
it('keeps every rule the rules list holds, and reads them all back in one result well under what providers save to files', async () => {
  const f = await fixture()
  for (let at = 0; at < 4; at++) await f.call('start_thread', f.start())
  const long = (kind: string, at: number) => `${kind} ${at + 1}: ${'synthetic words the user said about how threads start, merge and get checked, '.repeat(4)}`.slice(0, 280).trim()
  expect(await f.call('keep_state', { rules: Array.from({ length: WATCHER_KEPT_RULES_MAX }, (_, at) => long('Rule', at)),
    decisions: Array.from({ length: 12 }, (_, at) => long('Decision', at)), issues: Array.from({ length: 25 }, (_, at) => long('Issue', at)) })).toMatchObject({ status: 'ok' })
  expect(await f.call('keep_state', { add: [{ list: 'rules', text: 'One rule past the list.' }] })).toMatchObject({ status: 'refused', code: 'STATE_FULL',
    message: expect.stringContaining('do not drop, merge or close one to make room') })
  const read = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (read.status !== 'ok') throw new Error('read refused')
  expect(read.kept.rules).toHaveLength(WATCHER_KEPT_RULES_MAX)
  expect(Buffer.byteLength(JSON.stringify(read))).toBeLessThan(40_000)
})

it('pages the merge queue with the watched threads, a hundred to a page, leaving none out', async () => {
  const f = await fixture(), targets: string[] = []
  for (let at = 0; at < 6; at++) {
    const started = await f.call('start_thread', f.start())
    if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
    targets.push(started.target.threadId)
  }
  const host = f.workspace.host as unknown as { state: { snapshot: { threads: { id: string; pullRequests?: unknown[] }[] } }; touch(id: string): void }
  const record = host.state.snapshot
  targets.forEach((threadId, at) => {
    const links = Array.from({ length: 20 }, (_, index) => ({ url: `https://github.com/synthetic/project/pull/${at * 20 + index + 1}`, number: at * 20 + index + 1,
      title: 'Synthetic pull request', state: 'open' as const, draft: false, source: 'linked' as const, linkedAt: new Date().toISOString() }))
    record.threads.find(thread => thread.id === threadId)!.pullRequests = structuredClone(links)
    host.touch(threadId)
    showLinks(f, threadId, links)
  })
  const hostId = f.control.hostId()!
  for (let number = 1; number <= 120; number++) {
    const prUrl = `https://github.com/synthetic/project/pull/${number}`, prAt = new Date(Date.now() + number * 1_000).toISOString()
    f.service.pullRequestObserved({ url: prUrl, head: `synthetic-head-${number}`, observedAt: prAt, availability: 'available', checks: 'passed', checkCount: 1, state: 'open' })
    ;(f.service as unknown as { wakes: { evidence: { noteReady(t: WatcherThreadTarget, url: string, head: string, at: string): void } } })
      .wakes.evidence.noteReady({ hostId, threadId: targets[Math.floor((number - 1) / 20)]! }, prUrl, `synthetic-head-${number}`, prAt)
  }
  const first = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (first.status !== 'ok' || first.nextCursor === null) throw new Error('expected a second page')
  const second = watcherToolSchemas.read_state.output.parse(await f.call('read_state', { cursor: first.nextCursor }))
  if (second.status !== 'ok') throw new Error('read refused')
  expect(second.nextCursor).toBeNull()
  expect([...first.mergeQueue, ...second.mergeQueue].map(item => item.pullRequest.number)).toEqual(Array.from({ length: 120 }, (_, index) => index + 1))
  expect(first.mergeQueue).toHaveLength(100)
  // A later page reads with its first page's openOnly, and a compaction between pages starts the read again (#2231).
  await f.call('keep_state', { add: [{ list: 'issues', text: '#1490 composer drops pasted images' }, { list: 'issues', text: '#1501 widget flicker' }] })
  await f.call('keep_state', { close: [{ id: 'i1', note: 'done: #1490 fixed by #1509' }] })
  const open = watcherToolSchemas.read_state.output.parse(await f.call('read_state', { openOnly: true }))
  if (open.status !== 'ok' || open.nextCursor === null) throw new Error('expected a second page')
  const openSecond = watcherToolSchemas.read_state.output.parse(await f.call('read_state', { cursor: open.nextCursor }))
  if (openSecond.status !== 'ok') throw new Error('read refused')
  expect(openSecond.kept.issues.map(line => line.id)).toEqual(['i2'])
  const delta = watcherToolSchemas.read_state.output.parse(await f.call('read_state', { openOnly: true, changedSince: openSecond.changeCursor! }))
  if (delta.status !== 'ok') throw new Error('read refused')
  expect(delta).toMatchObject({ mergeQueue: [], kept: { issues: [] }, nextCursor: null })
  const whole = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (whole.status !== 'ok' || whole.nextCursor === null) throw new Error('expected a second page')
  f.service.beforeDispatch({ type: 'compact-thread', commandId: randomUUID(), threadId: f.id }, undefined)
  expect(await f.call('read_state', { cursor: whole.nextCursor })).toMatchObject({ status: 'refused', code: 'CURSOR_EXPIRED', restartCursor: 'restart' })
  expect(f.service.stateNote()).toContain('call read_state')
})

it('saves none of Watcher’s kept words with Keep local history off', async () => {
  const f = await fixture(false)
  await f.call('keep_state', { rules: ['synthetic_private_rule_51c2'] })
  expect(await f.call('read_state', {})).toMatchObject({ kept: { rules: [expect.objectContaining({ text: 'synthetic_private_rule_51c2' })] } })
  const saved = await readFile(join(f.root, 'watcher-state.json'), 'utf8').catch(() => '')
  expect(saved).not.toContain('synthetic_private_rule_51c2')
})

it('compacts Watcher once its conversation passes 250K tokens while it rests, and tells it to read its state after', async () => {
  const f = await fixture()
  const real = f.control.watcherSnapshot.bind(f.control)
  let watcher: Partial<AgentThread> = { status: 'idle', requests: [], lastTurn: { id: 'synthetic-turn-1', status: 'completed' },
    usage: { contextUsed: 250_000, contextUpdatedAt: '2026-10-19T10:00:00.000Z', rateVersions: [], partial: false, updatedAt: '2026-10-19T10:00:00.000Z' } }
  vi.spyOn(f.control, 'watcherSnapshot').mockImplementation(() => {
    const snapshot = real()
    return { ...snapshot, capabilities: { ...snapshot.capabilities, compact: true },
      ...snapshot.providers ? { providers: snapshot.providers.map(provider => ({ ...provider, capabilities: { ...provider.capabilities, compact: true } })) } : {},
      threads: snapshot.threads.map(thread => thread.id === f.id ? { ...thread, ...watcher } : thread) }
  })
  vi.spyOn(f.control, 'hasPendingThreadWork').mockReturnValue(false)
  vi.spyOn(f.control, 'watcherWakeUpQueued').mockReturnValue(false)
  const command = vi.spyOn(f.control, 'command').mockResolvedValue(f.control.shell())
  const nudge = () => f.control.commandShell({ type: 'refresh', provider: 'codex' })
  // Sotto sends Watcher a message, here a wake-up, which starts its next turn.
  const sent = () => f.service.beforeDispatch({ type: 'send', commandId: randomUUID(), threadId: f.id, messageId: randomUUID(), text: 'synthetic news', wakeUp: true }, undefined)
  await nudge()
  // At the point, not past it.
  expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'compact-thread' }))
  expect(f.service.state().context).toMatchObject({ tokens: 250_000, compactAt: 250_000, canCompact: true, compacting: false })
  // Past the point, but Watcher's turn is running: it waits for Watcher to rest.
  watcher = { ...watcher, status: 'running', usage: { ...watcher.usage!, contextUsed: 262_000, contextUpdatedAt: '2026-10-19T10:01:00.000Z' } }
  await nudge()
  expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'compact-thread' }))
  watcher = { ...watcher, status: 'idle' }
  await nudge(); await nudge()
  expect(command.mock.calls.filter(([sent]) => sent.type === 'compact-thread')).toEqual([[{ type: 'compact-thread', threadId: f.id }]])
  expect(f.service.stateNote()).toBeUndefined()
  // The compaction finished: the next turn's note says to read the state back, until Watcher does.
  watcher = { ...watcher, compaction: { commandId: 'synthetic-compaction', status: 'completed' }, usage: { ...watcher.usage!, contextUsed: 31_000, contextUpdatedAt: '2026-10-19T10:02:00.000Z' } }
  await nudge()
  expect(f.service.stateNote()).toContain('call read_state')
  await f.call('read_state', {})
  expect(f.service.stateNote()).toBeUndefined()
  // A reading after the compaction that still says past the point, before Watcher's next turn reports, compacts nothing again.
  watcher = { ...watcher, usage: { ...watcher.usage!, contextUsed: 405_000, contextUpdatedAt: '2026-10-19T10:03:00.000Z' } }
  await nudge(); await nudge()
  expect(command.mock.calls.filter(([sent]) => sent.type === 'compact-thread')).toHaveLength(1)
  // Watcher's next turn still past it: one more try.
  sent()
  watcher = { ...watcher, lastTurn: { id: 'synthetic-turn-2', status: 'completed' }, usage: { ...watcher.usage!, contextUsed: 406_000, contextUpdatedAt: '2026-10-19T10:04:00.000Z' } }
  await nudge(); await nudge()
  expect(command.mock.calls.filter(([sent]) => sent.type === 'compact-thread')).toHaveLength(2)
  // It fails, and the provider reported the compaction as a turn of its own, as Codex does, or reports that turn only
  // after the compaction finished, as Claude Code does: no try until Sotto sends Watcher its next message.
  watcher = { ...watcher, compaction: { commandId: 'synthetic-compaction-2', status: 'failed' }, usage: { ...watcher.usage!, contextUpdatedAt: '2026-10-19T10:05:00.000Z' } }
  await nudge()
  watcher = { ...watcher, lastTurn: { id: 'synthetic-compaction-turn', status: 'failed' }, usage: { ...watcher.usage!, contextUpdatedAt: '2026-10-19T10:05:30.000Z' } }
  await nudge(); await nudge()
  expect(command.mock.calls.filter(([sent]) => sent.type === 'compact-thread')).toHaveLength(2)
  sent()
  watcher = { ...watcher, lastTurn: { id: 'synthetic-turn-3', status: 'completed' }, usage: { ...watcher.usage!, contextUpdatedAt: '2026-10-19T10:06:00.000Z' } }
  await nudge(); await nudge()
  expect(command.mock.calls.filter(([sent]) => sent.type === 'compact-thread')).toHaveLength(3)
})

/** Watcher's thread as the snapshot shows it, with compaction on offer and nothing queued, as the compaction tests need it. */
function compactableWatcher(f: Awaited<ReturnType<typeof fixture>>, tokens: number) {
  const real = f.control.watcherSnapshot.bind(f.control)
  const at = { watcher: { status: 'idle', requests: [], lastTurn: { id: 'synthetic-turn-1', status: 'completed' },
    usage: { contextUsed: tokens, contextUpdatedAt: '2026-10-19T10:00:00.000Z', rateVersions: [], partial: false, updatedAt: '2026-10-19T10:00:00.000Z' } } as Partial<AgentThread> }
  vi.spyOn(f.control, 'watcherSnapshot').mockImplementation(() => {
    const snapshot = real()
    return { ...snapshot, capabilities: { ...snapshot.capabilities, compact: true },
      ...snapshot.providers ? { providers: snapshot.providers.map(provider => ({ ...provider, capabilities: { ...provider.capabilities, compact: true } })) } : {},
      threads: snapshot.threads.map(thread => thread.id === f.id ? { ...thread, ...at.watcher } : thread) }
  })
  vi.spyOn(f.control, 'hasPendingThreadWork').mockReturnValue(false)
  const queued = vi.spyOn(f.control, 'watcherWakeUpQueued').mockReturnValue(false)
  const command = vi.spyOn(f.control, 'command').mockResolvedValue(f.control.shell())
  return { at, queued, command, compactions: () => command.mock.calls.filter(([sent]) => sent.type === 'compact-thread').length,
    nudge: () => f.control.commandShell({ type: 'refresh', provider: 'codex' }),
    sent: () => f.service.beforeDispatch({ type: 'send', commandId: randomUUID(), threadId: f.id, messageId: randomUUID(), text: 'synthetic news', wakeUp: true }, undefined),
    tokens: (contextUsed: number, minute: number) => ({ ...at.watcher.usage!, contextUsed, contextUpdatedAt: `2026-10-19T10:${String(minute).padStart(2, '0')}:00.000Z` }) }
}

it('compacts Watcher at the point chosen in Settings, read at every look, and reads that point back in its state', async () => {
  let point = 250_000
  const f = await fixture(true, { compactAt: () => point })
  const w = compactableWatcher(f, 300_000)
  await w.nudge(); await w.nudge()
  expect(w.compactions()).toBe(1)
  expect(f.service.state().context).toMatchObject({ tokens: 300_000, compactAt: 250_000 })
  expect(await f.call('read_state', {})).toMatchObject({ status: 'ok', compactAtTokens: 250_000 })
  w.at.watcher = { ...w.at.watcher, compaction: { commandId: 'synthetic-compaction', status: 'completed' }, usage: w.tokens(40_000, 2) }
  await w.nudge()
  // Raised past where Watcher's next turn leaves it: nothing to do.
  point = 600_000
  w.sent()
  w.at.watcher = { ...w.at.watcher, lastTurn: { id: 'synthetic-turn-2', status: 'completed' }, usage: w.tokens(500_000, 4) }
  await w.nudge(); await w.nudge()
  expect(w.compactions()).toBe(1)
  expect(f.service.state().context).toMatchObject({ tokens: 500_000, compactAt: 600_000 })
  expect(await f.call('read_state', {})).toMatchObject({ compactAtTokens: 600_000 })
  // Lowered below Watcher's size: it compacts at its next rest, as it would have passing the point.
  point = 450_000
  f.service.settingsChanged()
  expect(w.compactions()).toBe(2)
  expect(f.service.state().context).toMatchObject({ compactAt: 450_000 })
})

it('says Watcher rests for idle compaction only for its own thread, with no news queued, and owes it its state after one', async () => {
  const f = await fixture()
  const w = compactableWatcher(f, 180_000)
  await w.nudge()
  expect(f.service.stateNote()).toBeUndefined()
  expect(f.service.restsForIdleCompaction(f.id)).toBe(true)
  expect(f.service.restsForIdleCompaction('synthetic-other-thread')).toBe(false)
  w.queued.mockReturnValue(true)
  expect(f.service.restsForIdleCompaction(f.id)).toBe(false)
  w.queued.mockReturnValue(false)
  // Sotto's idle compaction finished: Watcher's next turn is told to read its state back.
  w.at.watcher = { ...w.at.watcher, compaction: { commandId: 'synthetic-idle-compaction', status: 'completed', idle: true }, usage: w.tokens(30_000, 55) }
  await w.nudge()
  expect(f.service.stateNote()).toContain('call read_state')
  expect(w.compactions()).toBe(0)
})

it('tells Watcher to read its state after its context drops by more than half, as when Muse compacts', async () => {
  const f = await fixture()
  const real = f.control.watcherSnapshot.bind(f.control)
  let tokens = 300_000
  vi.spyOn(f.control, 'watcherSnapshot').mockImplementation(() => {
    const snapshot = real()
    return { ...snapshot, threads: snapshot.threads.map(thread => thread.id === f.id ? { ...thread, usage: { contextUsed: tokens, contextUpdatedAt: `2026-10-19T10:00:0${tokens > 200_000 ? 0 : 1}.000Z`,
      rateVersions: [], partial: false, updatedAt: '2026-10-19T10:00:00.000Z' } } : thread) }
  })
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(f.service.stateNote()).toBeUndefined()
  tokens = 40_000
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(f.service.stateNote()).toContain('call read_state')
})

it.each([true, false])('takes a smaller context on another model for another conversation’s size, not a compaction (reading names its model: %s)', async named => {
  const f = await fixture()
  const real = f.control.watcherSnapshot.bind(f.control)
  let reading: { tokens: number; modelId: string; at: string | undefined } = { tokens: 300_000, modelId: 'synthetic-model-a', at: '2026-10-19T10:00:00.000Z' }
  vi.spyOn(f.control, 'watcherSnapshot').mockImplementation(() => {
    const snapshot = real()
    return { ...snapshot, threads: snapshot.threads.map(thread => thread.id === f.id ? { ...thread, modelId: reading.modelId, usage: { contextUsed: reading.tokens,
      ...named ? { modelId: reading.modelId } : {}, ...reading.at ? { contextUpdatedAt: reading.at } : {}, rateVersions: [], partial: false, updatedAt: '2026-10-19T10:00:00.000Z' } } : thread) }
  })
  const nudge = () => f.control.commandShell({ type: 'refresh', provider: 'codex' })
  await nudge()
  // The model changes before its first reading comes. A token update that keeps the old size and drops its time, as
  // Muse's does, is not the new model's either. Then the new model's own reading is far smaller.
  reading = { ...reading, modelId: 'synthetic-model-b' }
  await nudge()
  reading = { ...reading, at: undefined }
  await nudge()
  reading = { ...reading, tokens: 40_000, at: '2026-10-19T10:01:00.000Z' }
  await nudge()
  expect(f.service.stateNote()).toBeUndefined()
  // A drop on the new model is still a compaction.
  reading = { ...reading, tokens: 120_000, at: '2026-10-19T10:02:00.000Z' }
  await nudge()
  reading = { ...reading, tokens: 30_000, at: '2026-10-19T10:03:00.000Z' }
  await nudge()
  expect(f.service.stateNote()).toContain('call read_state')
})

it('asks Watcher to read its state after any Compact context for its conversation, whatever the provider reports', async () => {
  const f = await fixture()
  expect(f.service.stateNote()).toBeUndefined()
  // Asked for, it owes nothing yet: control may still refuse it.
  f.service.userCommand({ type: 'compact-thread', threadId: f.id }, f.id, false)
  expect(f.service.stateNote()).toBeUndefined()
  f.service.beforeDispatch({ type: 'compact-thread', commandId: randomUUID(), threadId: f.id }, undefined)
  expect(f.service.stateNote()).toContain('call read_state')
  // A refused read, as for an expired cursor, has not read the state back, so the reminder stays.
  expect(await f.call('read_state', { cursor: `${randomUUID()}:100` })).toMatchObject({ status: 'refused', code: 'CURSOR_EXPIRED' })
  expect(f.service.stateNote()).toContain('call read_state')
  await f.call('read_state', {})
  expect(f.service.stateNote()).toBeUndefined()
})

it('keeps trailing Antigravity Neon discoverable in list_projects past 100 earlier ready models and supports provider narrowing', async () => {
  const smallCatalog = [
    ...Array.from({ length: 40 }, (_, index) => ({ id: `codex-${index}`, name: `Codex ${index}`, provider: 'Codex', providerId: 'codex' as const, ready: true })),
    { id: 'antigravity-neon', name: 'Gemini 4 Neon', provider: 'Antigravity', providerId: 'antigravity' as const, ready: true },
  ]
  expect(selectWatcherWorkerModels(smallCatalog, 100).map(item => item.id)).toEqual(smallCatalog.map(item => item.id))

  const antigravity = await antigravityFixture(undefined, 10_000)
  cleanups.push(antigravity.cleanup)
  await antigravity.script({ newModels: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon', thinking: ['low', 'high'] }] })
  const codex = new FakeProviderHost()
  codex.state.models = Array.from({ length: 105 }, (_, index) => ({
    id: `codex-model-${index}`, name: `Codex Model ${index}`, provider: 'Codex', providerId: 'codex', ready: true,
    reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low', runtimeModes: ['approval-required', 'full-access'],
  }))
  const directory = join(antigravity.root, 'sotto'), projectPath = join(antigravity.root, 'project')
  await mkdir(projectPath, { recursive: true })
  codex.state.projects = [{ id: 'project', title: 'Project', path: projectPath }]
  const credentials = await testCredentials(join(directory, 'vault'), { mode: 'unavailable' })
  const settings = { ...DEFAULT_SETTINGS, threadTitles: false }
  const runtime = await createAgentRuntime({
    directory, credentials, watcherEnabled: true, settings: () => settings, writingSettings: async () => settings,
    historyEnabled: () => true, openExternal: async () => undefined, reasoner: {},
    providers: { antigravity: antigravity.adapter, codex, claude: new FakeProviderHost(), grok: new FakeProviderHost(), devin: new FakeProviderHost() },
  })
  cleanups.push(runtime.close)
  await runtime.agentControl.commandShell({ type: 'connect', provider: 'codex' })
  await runtime.agentControl.commandShell({ type: 'connect', provider: 'antigravity' })
  const model = runtime.agentControl.shell().host.models.find(item => item.providerId === 'codex' && item.ready)!
  expect(await runtime.watcher!.open({ provider: 'codex', modelId: model.id })).toMatchObject({ status: 'ok' })
  const watcherId = runtime.watcher!.state().current!.target.threadId

  const all = watcherToolSchemas.list_projects.output.parse((await runtime.watcherTools!.call(watcherId, 'list_projects', { includeModels: true })).structuredContent)
  if (all.status !== 'ok') throw new Error('list_projects refused')
  expect('workers' in all.projects[0]!).toBe(false)
  const workers = all.workersByHost![0]!.workers
  expect(workers).toHaveLength(100)
  expect(workers.some(item => item.provider === 'antigravity' && item.modelId === 'native:antigravity:model:gemini-4-neon')).toBe(true)
  // Original relative order (Codex before Antigravity) is preserved.
  const firstAntigravity = workers.findIndex(item => item.provider === 'antigravity')
  expect(firstAntigravity).toBeGreaterThan(0)
  expect(workers.slice(0, firstAntigravity).every(item => item.provider === 'codex')).toBe(true)
  expect(workers.slice(firstAntigravity).every(item => item.provider === 'antigravity')).toBe(true)

  const filtered = watcherToolSchemas.list_projects.output.parse((await runtime.watcherTools!.call(watcherId, 'list_projects', { includeModels: true, provider: 'antigravity' })).structuredContent)
  if (filtered.status !== 'ok') throw new Error('filtered list_projects refused')
  expect(filtered.workersByHost![0]!.workers.every(item => item.provider === 'antigravity')).toBe(true)
  expect(filtered.workersByHost![0]!.workers.map(item => item.modelId)).toContain('native:antigravity:model:gemini-4-neon')
}, 90_000)

it('parks and unparks watched threads without unparking on PR events, and auto-unparks on a new turn', async () => {
  const f = await fixture()
  const started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  await f.finish(started.target.threadId)
  const parked = watcherParkThreadOutputSchema.parse((await f.tools.call(f.id, WATCHER_PARK_TOOL, { target: started.target })).structuredContent)
  expect(parked).toEqual({ status: 'ok', target: started.target, parked: true })
  const readParked = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (readParked.status !== 'ok') throw new Error('read refused')
  expect(readParked.watching.find(row => row.target.threadId === started.target.threadId))
    .toMatchObject({ parked: true, waitsOn: 'Nothing. It is parked.' })
  // Pull request observation alone never unparks a parked watch.
  const prUrl = 'https://github.com/synthetic/project/pull/901'
  const host = f.workspace.host as unknown as { state: { snapshot: { threads: { id: string; pullRequests?: unknown[] }[] } }; touch(id: string): void }
  host.state.snapshot.threads.find(thread => thread.id === started.target.threadId)!.pullRequests = [
    { url: prUrl, number: 901, title: 'Synthetic PR', state: 'open', draft: false, source: 'linked', linkedAt: new Date().toISOString() }]
  host.touch(started.target.threadId)
  f.service.pullRequestObserved({ url: prUrl, head: 'a'.repeat(40), observedAt: new Date().toISOString(), availability: 'available', checks: 'failed', checkCount: 1, state: 'open' })
  const afterPr = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (afterPr.status !== 'ok') throw new Error('read refused')
  expect(afterPr.watching.find(row => row.target.threadId === started.target.threadId)?.parked).toBe(true)
  // Watcher sending a follow-up automatically unparks the watch.
  await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: started.target, text: 'Continue with review.' })
  const afterSend = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (afterSend.status !== 'ok') throw new Error('read refused')
  expect(afterSend.watching.find(row => row.target.threadId === started.target.threadId)?.parked).toBeUndefined()
  // Re-parking and sending directly as the user also auto-unparks.
  await f.finish(started.target.threadId)
  expect(watcherParkThreadOutputSchema.parse((await f.tools.call(f.id, WATCHER_PARK_TOOL, { target: started.target, parked: true })).structuredContent)).toMatchObject({ parked: true })
  expect((await f.control.commandShell({ type: 'manual-send', threadId: started.target.threadId, draftId: randomUUID(), text: 'User follow-up' })).error).toBeNull()
  const afterUser = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (afterUser.status !== 'ok') throw new Error('read refused')
  expect(afterUser.watching.find(row => row.target.threadId === started.target.threadId)?.parked).toBeUndefined()
})

it('matches origin repo slugs in list_projects query and deduplicates workersByHost across projects', async () => {
  const f = await fixture()
  const dir = await mkdtemp(join(tmpdir(), 'talk-to-text-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const git = promisify(execFile)
  await git('git', ['init', '-q', dir])
  await git('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/millZach/SottoApp.git'])
  const added = await f.call('add_project', { requestId: f.requestId, retryKey: randomUUID(), path: dir, title: 'Talk to Text Application' })
  if (added.status !== 'ok' || !('project' in added)) throw new Error('add_project refused')
  const matched = await f.call('list_projects', { query: 'SottoApp', includeModels: true })
  if (matched.status !== 'ok' || !('projects' in matched)) throw new Error('list_projects refused')
  expect(matched.projects.map(project => ({ title: project.title, repository: project.repository }))).toEqual([
    { title: 'Talk to Text Application', repository: 'millZach/SottoApp' }])
  expect(matched.projects.every(project => !('workers' in project))).toBe(true)
  expect(matched.workersByHost).toHaveLength(1)
  const all = await f.call('list_projects', { includeModels: true })
  if (all.status !== 'ok' || !('projects' in all)) throw new Error('list_projects all refused')
  expect(all.projects.length).toBeGreaterThanOrEqual(2)
  expect(all.workersByHost).toHaveLength(1)
  expect(all.projects.every(project => !('workers' in project))).toBe(true)
})

it('auto-prunes permanently missing local watched threads from watching while keeping dormant or remote ones', async () => {
  const f = await fixture(true, { settledLookAfterMs: 0 })
  const localHostId = f.control.hostId()!
  const missingWatchTarget = { hostId: localHostId, threadId: randomUUID() }
  const missingParticipantTarget = { hostId: localHostId, threadId: randomUUID() }
  const dormantTarget = { hostId: localHostId, threadId: randomUUID() }
  const remoteWatchTarget = { hostId: '99999999-9999-4999-8999-999999999999', threadId: 'remote-missing' }
  // Mark one thread dormant (hidden behind an Owl feature gate) and seed missing local + remote watches/participants.
  ;(f.workspace.host as { dormantThreadIds?: () => readonly string[] }).dormantThreadIds = () => [dormantTarget.threadId]
  await f.control.watcherRecords.update(record => {
    const at = new Date().toISOString()
    ;(record.watches ??= []).push(
      { id: randomUUID(), target: missingWatchTarget, createdAt: at, generation: 0 },
      { id: randomUUID(), target: dormantTarget, createdAt: at, generation: 0 },
      { id: randomUUID(), target: remoteWatchTarget, createdAt: at, generation: 0 },
    )
    record.requests.find(item => item.id === f.requestId)!.participants.push({
      target: missingParticipantTarget, requestId: f.requestId, startedBy: 'watcher', generation: 0, state: 'participating', promptCount: 1,
    })
  })
  // Trigger a host publish so WatcherService.lookForSettled() runs with settledLookAfterMs: 0.
  f.workspace.adapters.codex.emit()
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  await expect.poll(async () => {
    const read = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
    return read.status === 'ok'
      && !read.watching.some(row => row.target.threadId === missingWatchTarget.threadId || row.target.threadId === missingParticipantTarget.threadId)
  }, { timeout: 5_000 }).toBe(true)
  const read = watcherToolSchemas.read_state.output.parse(await f.call('read_state', {}))
  if (read.status !== 'ok') throw new Error('read refused')
  expect(read.watching.some(row => row.target.threadId === dormantTarget.threadId)).toBe(true)
  expect(read.watching.some(row => row.target.hostId === remoteWatchTarget.hostId && row.target.threadId === remoteWatchTarget.threadId)).toBe(true)
  expect(f.control.watcherRecords.copy().requests.find(item => item.id === f.requestId)?.participants
    .find(item => item.target.threadId === missingParticipantTarget.threadId)?.automationStopped).toBe(true)
})

it('persists delivered READY TO MERGE in readyPullRequests across Watcher restarts', async () => {
  const f = await fixture()
  const started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  await f.finish(started.target.threadId)
  const prUrl = 'https://github.com/synthetic/project/pull/812', head = '8'.repeat(40)
  const links = [{ url: prUrl, number: 812, title: 'Persisted train PR', state: 'open' as const, draft: false, source: 'linked' as const, linkedAt: new Date().toISOString() }]
  const host = f.workspace.host as unknown as { state: { snapshot: { threads: { id: string; pullRequests?: unknown[] }[] } }; touch(id: string): void }
  host.state.snapshot.threads.find(thread => thread.id === started.target.threadId)!.pullRequests = structuredClone(links)
  host.touch(started.target.threadId)
  showLinks(f, started.target.threadId, links)
  f.service.pullRequestObserved({ url: prUrl, head, observedAt: new Date().toISOString(), availability: 'available', checks: 'passed', checkCount: 1, state: 'open' })
  await f.service.threadReady(started.target, { pullRequest: prUrl, head })
  // Simulate the READY wake event already having been delivered and recorded in wakeEventIds before restart.
  await f.control.watcherRecords.update(record => {
    expect(record.readyPullRequests).toHaveLength(1)
    record.wakeEventIds = [...record.wakeEventIds ?? []]
  })
  f.service.close()
  const restarted = new WatcherService({ ordinaryBatch: SHORT_BATCH, directory: f.root, host: f.workspace.host, control: f.control, historyEnabled: () => true })
  const restartedTools = new WatcherToolServer(restarted)
  cleanups.push(async () => { restarted.close(); await restartedTools.close() })
  await restarted.recover()
  // Fresh GitHub observation clears staleness after restart without re-sending ready_to_merge.
  restarted.pullRequestObserved({ url: prUrl, head, observedAt: new Date().toISOString(), availability: 'available', checks: 'passed', checkCount: 1, state: 'open' })
  const read = watcherToolSchemas.read_state.output.parse((await restartedTools.call(f.id, 'read_state', {})).structuredContent)
  if (read.status !== 'ok') throw new Error('read refused')
  expect(read.mergeQueue.map(item => item.pullRequest.number)).toContain(812)
})

// December 5, 2026: a paired host's threads leave the list while it reconnects, and their merge train went with them, so a
// READY TO MERGE the record still held had no place and GO MERGE was held; and READY TO MERGE for merged pull requests
// stayed in the record for good.
it('takes a lost merge-train place again from the saved READY TO MERGE, and lets it go once its pull request merges', async () => {
  const f = await fixture()
  const started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  await f.finish(started.target.threadId)
  const prUrl = 'https://github.com/synthetic/project/pull/813', head = '8'.repeat(40)
  const links = [{ url: prUrl, number: 813, title: 'Train PR', state: 'open' as const, draft: false, source: 'linked' as const, linkedAt: new Date().toISOString() }]
  const host = f.workspace.host as unknown as { state: { snapshot: { threads: { id: string; pullRequests?: unknown[] }[] } }; touch(id: string): void }
  host.state.snapshot.threads.find(thread => thread.id === started.target.threadId)!.pullRequests = structuredClone(links)
  host.touch(started.target.threadId)
  showLinks(f, started.target.threadId, links)
  const observed = (state: 'open' | 'closed' | 'merged', observedAt = new Date().toISOString()) => f.service.pullRequestObserved({ url: prUrl, head, observedAt, availability: 'available', checks: 'passed', checkCount: 1, state })
  observed('open')
  await f.service.threadReady(started.target, { pullRequest: prUrl, head })
  const queue = async () => {
    const read = watcherToolSchemas.read_state.output.parse((await f.tools.call(f.id, 'read_state', {})).structuredContent)
    if (read.status !== 'ok') throw new Error('read refused')
    return read.mergeQueue.map(item => item.pullRequest.number)
  }
  expect(await queue()).toContain(813)
  // The thread leaves the list for a moment and comes back: its place in memory is gone, the record's READY TO MERGE is not.
  f.service.wakes.evidence.removeMissingOf([JSON.stringify([started.target.hostId, started.target.threadId])], () => false)
  observed('open')
  expect(f.service.wakes.evidence.trainOf(started.target, prUrl)).toBeUndefined()
  expect(await queue()).toContain(813)
  // A late read of a close from before the READY TO MERGE, as of one since reopened, takes nothing.
  observed('closed', new Date(Date.now() - 60_000).toISOString())
  await new Promise(resolve => setImmediate(resolve))
  expect(f.control.watcherRecords.copy().readyPullRequests).toHaveLength(1)
  // Merged: its READY TO MERGE is done with.
  observed('merged')
  await vi.waitFor(() => expect(f.control.watcherRecords.copy().readyPullRequests ?? []).toEqual([]))
})

// SBB-2994-N3: a close took the READY TO MERGE out of the record but left its place in the train in memory, which is read
// first, so the pull request reopened on the same head kept its place from before the close.
it('lets a closed pull request go from the merge train in memory too, so a reopen waits for a new READY TO MERGE', async () => {
  const f = await fixture()
  const started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  await f.finish(started.target.threadId)
  const prUrl = 'https://github.com/synthetic/project/pull/814', head = '9'.repeat(40)
  const links = [{ url: prUrl, number: 814, title: 'Reopened PR', state: 'open' as const, draft: false, source: 'linked' as const, linkedAt: new Date().toISOString() }]
  const host = f.workspace.host as unknown as { state: { snapshot: { threads: { id: string; pullRequests?: unknown[] }[] } }; touch(id: string): void }
  host.state.snapshot.threads.find(thread => thread.id === started.target.threadId)!.pullRequests = structuredClone(links)
  host.touch(started.target.threadId)
  showLinks(f, started.target.threadId, links)
  const observed = (state: 'open' | 'closed') => f.service.pullRequestObserved({ url: prUrl, head, observedAt: new Date().toISOString(), availability: 'available', checks: 'passed', checkCount: 1, state })
  observed('open')
  await f.service.threadReady(started.target, { pullRequest: prUrl, head })
  expect(f.service.wakes.evidence.trainOf(started.target, prUrl)?.ready?.head).toBe(head)
  await new Promise(resolve => setTimeout(resolve, 5))
  observed('closed')
  await vi.waitFor(() => expect(f.control.watcherRecords.copy().readyPullRequests ?? []).toEqual([]))
  expect(f.service.wakes.evidence.trainOf(started.target, prUrl)?.ready).toBeUndefined()
  // Reopened on the same head: open again, but in the train only once its thread says READY TO MERGE again.
  observed('open')
  const read = watcherToolSchemas.read_state.output.parse((await f.tools.call(f.id, 'read_state', {})).structuredContent)
  if (read.status !== 'ok') throw new Error('read refused')
  expect(read.mergeQueue.map(item => item.pullRequest.number)).not.toContain(814)
  // Out of order: a READY TO MERGE before a close, another after the reopen, and the close read late. The newer word
  // stays, and its place starts with it, not before the close.
  await f.service.threadReady(started.target, { pullRequest: prUrl, head })
  await new Promise(resolve => setTimeout(resolve, 5))
  const closedAt = new Date().toISOString()
  await new Promise(resolve => setTimeout(resolve, 5))
  await f.service.threadReady(started.target, { pullRequest: prUrl, head })
  const place = f.service.wakes.evidence.trainOf(started.target, prUrl)!
  expect(Date.parse(place.since)).toBeLessThan(Date.parse(closedAt))
  f.service.pullRequestObserved({ url: prUrl, head, observedAt: closedAt, availability: 'available', checks: 'passed', checkCount: 1, state: 'closed' })
  expect(f.service.wakes.evidence.trainOf(started.target, prUrl)).toMatchObject({ since: place.ready!.at, ready: place.ready })
})

it('unparks on user re-watch, ignores Watcher’s own in-flight send when parking, and supports parking request-only watches', async () => {
  const f = await fixture()
  const started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  await f.finish(started.target.threadId)
  // Watcher’s own send lands while parked: its recorded messageId must not auto-unpark on the next observe.
  const sent = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: started.target, text: 'Run check' })
  if (sent.status !== 'ok' || !('receipt' in sent)) throw new Error('send refused')
  expect(watcherParkThreadOutputSchema.parse((await f.tools.call(f.id, WATCHER_PARK_TOOL, { target: started.target, parked: true })).structuredContent)).toMatchObject({ parked: true })
  const session = f.workspace.adapters.codex.state.threads.find(item => item.id === f.workspace.registry.byThread(started.target.threadId)!.sessionId)!
  const watcherMessageId = f.control.watcherRecords.copy().operations.find(item => item.id === sent.receipt.operationId)?.messageId ?? sent.receipt.messageId!
  await f.control.watcherRecords.update(record => {
    const watch = record.watches?.find(item => item.target.threadId === started.target.threadId)
    if (watch) watch.lastUserMessageId = 'prior-user-head'
  })
  session.messages.push({ id: watcherMessageId, role: 'user', text: 'Run check', createdAt: new Date().toISOString() })
  f.workspace.adapters.codex.emit()
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(f.service.state().watchedThreads.find(row => row.target.threadId === started.target.threadId)?.parked).toBe(true)
  // User explicitly re-watching clears live.parked.
  expect((await f.service.watchThread({ target: started.target })).status).toBe('ok')
  expect(f.service.state().watchedThreads.find(row => row.target.threadId === started.target.threadId)?.parked).toBeUndefined()
  // A thread watched only through an active participating request (no standing watch) can also be parked and unparked.
  await f.finish(started.target.threadId)
  await f.control.watcherRecords.update(record => { record.watches = [] })
  expect(watcherParkThreadOutputSchema.parse((await f.tools.call(f.id, WATCHER_PARK_TOOL, { target: started.target, parked: true })).structuredContent)).toMatchObject({ parked: true })
  expect(f.service.state().watchedThreads.find(row => row.target.threadId === started.target.threadId)?.parked).toBe(true)
  expect(watcherParkThreadOutputSchema.parse((await f.tools.call(f.id, WATCHER_PARK_TOOL, { target: started.target, parked: false })).structuredContent)).toMatchObject({ parked: false })
  expect(f.service.state().watchedThreads.find(row => row.target.threadId === started.target.threadId)?.parked).toBeUndefined()
})

it('does not negative-cache project repo slugs when projectOrigins throws transiently', async () => {
  let fail = true
  let projectId = ''
  const f = await fixture(true, {
    projectOrigins: async () => {
      if (fail) throw new Error('temporary origin lookup error')
      return { projects: [{ projectId, repository: { host: 'github.com', owner: 'millZach', name: 'TransientRecoveredRepo' } }] }
    },
  })
  const dir = await mkdtemp(join(tmpdir(), 'transient-origin-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const added = await f.call('add_project', { requestId: f.requestId, retryKey: randomUUID(), path: dir, title: 'Local Folder Only' })
  if (added.status !== 'ok' || !('project' in added) || !('target' in added.project)) throw new Error('add_project refused')
  projectId = added.project.target.projectId
  // Transient read failure on a plain folder must not poison the slug cache for 60s.
  const first = await f.call('list_projects', { query: 'TransientRecoveredRepo' })
  if (first.status !== 'ok' || !('projects' in first)) throw new Error('list_projects first refused')
  expect(first.projects).toHaveLength(0)
  fail = false
  const recovered = await f.call('list_projects', { query: 'TransientRecoveredRepo' })
  if (recovered.status !== 'ok' || !('projects' in recovered)) throw new Error('list_projects second refused')
  expect(recovered.projects.map(item => item.repository)).toEqual(['millZach/TransientRecoveredRepo'])
})

