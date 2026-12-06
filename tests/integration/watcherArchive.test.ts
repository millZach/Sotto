// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { open, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { WatcherService } from '../../src/main/agents/watcher'
import { WatcherToolServer } from '../../src/main/agents/watcherTools'
import { watcherRecordSchema, watcherToolSchemas, type WatcherRecord } from '../../src/shared/watcher'
import type { AgentThread } from '../../src/shared/agents'
import { watcherTakeovers } from '../../src/shared/watcherRoom'
import { joinedReceipts, liveReceipts, recalledConversation } from '../../src/renderer/src/watcher/watcherConversationWork'
import { WATCHER_ARCHIVE_FILE, WATCHER_LIVE_CLOSED_REQUESTS, WatcherArchive, watcherArchiveChoice } from '../../src/main/agents/watcherArchive'
import { addWatcherHistory } from '../fixtures/ownerScale'
import { WatcherLaunchProfiles } from '../../src/main/agents/watcherLaunchProfiles'
import { agentControlFixture } from '../fixtures/agentControlFixture'
import { workspaceFixture } from '../fixtures/workspaceFixture'
import { savedWatcherRecord } from '../fixtures/savedWatcher'
import { WATCHER_RECORD_FILE } from '../../src/main/agents/watcherRecordFile'

// Watcher's archive (#1759) changes nothing Watcher does: a read of an archived operation, a retry of archived work and a
// new call under an archived request answer exactly as they did while the live record held them.
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

/** A result without the times it was read at, which move between two reads of the same thing. */
const steady = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (name, item: unknown) => name === 'observedAt' ? undefined : item))

it('answers reads, retries and new calls on archived work as it did before the work was archived', async () => {
  const workspace = await workspaceFixture(undefined, { history: true })
  cleanups.push(workspace.remove)
  const f = await agentControlFixture({ directory: workspace.root, host: workspace.host,
    credentialOptions: { mode: 'unavailable' }, control: { historyEnabled: () => true, watcherEnabled: true } })
  const service = new WatcherService({ directory: f.root, host: workspace.host, control: f.control, historyEnabled: () => true })
  const tools = new WatcherToolServer(service)
  workspace.host.useWatcherTools(tools)
  cleanups.push(async () => { service.close(); await tools.close(); f.control.dispose(); await f.control.closed(); await workspace.stop() })
  await f.control.start()
  await f.control.commandShell({ type: 'connect', provider: 'codex' })
  await service.recover()
  const model = f.control.shell().host.models.find(item => item.providerId === 'codex')!
  expect(await service.open({ provider: 'codex', modelId: model.id })).toMatchObject({ status: 'ok' })
  const watcherId = service.state().current!.target.threadId
  expect((await f.control.commandShell({ type: 'manual-send', threadId: watcherId, draftId: randomUUID(), text: 'Synthetic Watcher user request' })).error).toBeNull()
  const requestId = service.state().requests.at(-1)!.id
  const call = async <N extends keyof typeof watcherToolSchemas>(name: N, input: unknown) =>
    watcherToolSchemas[name].output.parse((await tools.call(watcherId, name, input)).structuredContent)
  const project = f.control.shell().host.projects.find(item => item.providerId === 'codex')!
  const start = { requestId, retryKey: randomUUID(), project: { hostId: f.control.hostId()!, projectId: project.id },
    modelId: model.id, title: 'Synthetic worker', workingCopy: { kind: 'shared' }, firstPrompt: 'Synthetic first prompt' }
  const started = await call('start_thread', start)
  if (started.status !== 'ok' || !('target' in started)) throw new Error('The start was refused.')
  const send = { requestId, retryKey: randomUUID(), target: started.target, text: 'Synthetic follow-up', delivery: 'queue' }
  const sent = await call('send_to_thread', send)
  expect(sent).toMatchObject({ status: 'ok' })
  const operations = service.state().receipts.filter(item => item.requestId === requestId).map(item => item.id)
  expect(operations).toHaveLength(2)
  // The request's turn is over: its work is closed, as archived work always is.
  await f.control.watcherRecords.update(record => { const request = record.requests.find(item => item.id === requestId)!; request.state = 'closed'; request.closedAt = new Date().toISOString()
    // A closed request holds no reservation once its threads no longer need one.
    record.reservations = record.reservations.filter(item => item.requestId !== requestId) })
  const turnId = f.control.watcherRecords.view().operations.find(item => item.id === operations[0])!.promptTurnId!
  const laterId = randomUUID(), laterOperation = randomUUID(), at = new Date().toISOString()
  await f.control.watcherRecords.update(record => {
    record.requests.push({ id: laterId, watcher: record.current!.target, rootUserMessageId: `synthetic-later-${laterId}`, state: 'closed', createdAt: at, closedAt: at,
      participants: [{ target: started.target, requestId: laterId, startedBy: 'watcher', generation: 0, state: 'relinquished', promptCount: 1 }] })
    record.operations.push({ id: laterOperation, requestId: laterId, retryKey: randomUUID(), digest: 'a'.repeat(64), promptTurnId: turnId, action: 'send', target: started.target,
      generation: 0, deliveryState: 'accepted', createdAt: at, updatedAt: at, receiptId: `receipt-${laterOperation}`, cardId: `card-${laterOperation}`, outcome: 'answered', outcomeAt: at })
  })

  // The window shows Watcher's conversation, as its open pane does.
  await f.control.command({ type: 'observe-threads', threadIds: [watcherId] })
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  await expect.poll(() => f.control.watcherSnapshot().threads.find(item => item.id === watcherId)?.messages.length ?? 0).toBeGreaterThan(0)
  // What the window shows of Watcher's work, joined as its pane joins it: each receipt card under its message of
  // Watcher's conversation, the room's own and what the conversation shown back recalled. The room carries the request
  // in its own list or in what was recalled.
  const cards = () => {
    const state = service.state(), own = liveReceipts(state.receipts, state.receiptReplies)
    const shown = joinedReceipts(own.byMessage, own.operations, recalledConversation(state.recalled, state.current?.target))
    return (f.control.watcherSnapshot().threads.find(item => item.id === watcherId)?.messages ?? [])
      .flatMap(message => (shown.get(message.id) ?? []).map(operation => ({ messageId: message.id, operation })))
  }
  const requestsHeld = () => { const state = service.state(); return [...state.recalled?.requests ?? [], ...state.requests].filter(item => item.id === requestId) }
  const room = () => steady({ cards: cards().filter(item => item.operation.requestId === requestId), requests: requestsHeld() })
  const shown = room()
  expect(shown).toMatchObject({ cards: { length: 2 }, requests: { length: 1 } })
  const asked = async () => steady({
    reads: await Promise.all([...operations, laterOperation].map(operationId => call('read_operation', { operationId }))),
    startRetry: await call('start_thread', start),
    sendRetry: await call('send_to_thread', send),
    conflict: await call('send_to_thread', { ...send, text: 'Another follow-up' }),
    newCall: await call('send_to_thread', { ...send, retryKey: randomUUID() }),
    started: service.startedByWatcher(started.target.hostId, started.target.threadId),
  })
  const before = await asked()
  expect(before).toMatchObject({ startRetry: { status: 'ok' }, sendRetry: { status: 'ok' }, conflict: { status: 'refused', code: 'RETRY_KEY_CONFLICT' },
    newCall: { status: 'refused', code: 'REQUEST_NOT_ACTIVE' }, started: true })
  // The later send counts the two archived ones of its turn: three prompts to that thread in the turn.
  expect((before as { reads: { limits: { promptCount: number } }[] }).reads[2]!.limits.promptCount).toBe(3)

  expect(await f.control.watcherRecords.archiveWork([requestId], () => ({ archivable: [requestId], held: new Set<string>() }))).toBe(1)
  expect(f.control.watcherRecords.view().requests.some(item => item.id === requestId)).toBe(false)
  {
    // As Sotto starts: the archive's index is still being read when Watcher reads the later operation, whose turn has two
    // archived prompts. The read waits for the index rather than count one.
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const prototype = WatcherArchive.prototype as unknown as { load(): Promise<void> }, load = prototype.load
    const loading = vi.spyOn(prototype, 'load').mockImplementation(async function (this: WatcherArchive) { await gate; return load.call(this) })
    const starting = new WatcherArchive(f.root, () => true)
    loading.mockRestore()
    const archived = f.control.watcherRecords.archive
    Object.assign(f.control.watcherRecords, { archive: starting })
    const reading = call('read_operation', { operationId: laterOperation })
    await new Promise(resolve => setTimeout(resolve, 50))
    // A pass over the threads then waits for the index too, rather than take Watcher's archived start at the head of the
    // thread it started for the user's turn and pause its watch (#1783).
    service.observe(f.control.watcherSnapshot(), new Set())
    const watchOf = () => f.control.watcherRecords.view().watches!.find(item => item.target.threadId === started.target.threadId)!
    expect(watchOf()).toMatchObject({ pausedByUserMessageId: null })
    // Meanwhile the user's own message, already fenced when Sotto sent it, reaches the head of that thread. The pass the
    // index lets through still knows it as Sotto's send, so the one instruction is not taken over a second time.
    const userMessage = `synthetic-user-${randomUUID()}`, watched = { ...watchOf() }
    const fenced = { target: started.target, at: new Date().toISOString(), lastRequestId: null,
      userDrafts: [{ draftId: randomUUID(), digest: 'b'.repeat(64), messageId: userMessage }] }
    await f.control.watcherRecords.update(record => { record.localTakeovers = [...(record.localTakeovers ?? []), structuredClone(fenced)] })
    const host = f.control.watcherSnapshot()
    vi.spyOn(f.control, 'watcherSnapshot').mockReturnValue({ ...host,
      threads: host.threads.map(thread => thread.id === started.target.threadId ? { ...thread, lastUserMessageId: userMessage } : thread) })
    vi.spyOn(f.control, 'knownUserMessages').mockReturnValue(new Set([userMessage]))
    service.observe(f.control.watcherSnapshot(), new Set([userMessage]))
    release()
    expect(await reading).toMatchObject({ status: 'ok', limits: { promptCount: 3 } })
    await starting.ready()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(watchOf()).toMatchObject({ generation: watched.generation, lastUserMessageId: userMessage })
    expect(f.control.watcherRecords.view().localTakeovers?.find(item => item.target.threadId === started.target.threadId)).toEqual(fenced)
    vi.restoreAllMocks()
    await f.control.watcherRecords.update(record => {
      record.localTakeovers = record.localTakeovers!.filter(item => item !== record.localTakeovers!.find(takeover => takeover.target.threadId === started.target.threadId))
      Object.assign(record.watches!.find(item => item.id === watched.id)!, { lastUserMessageId: watched.lastUserMessageId, pausedByUserMessageId: null })
    })
    Object.assign(f.control.watcherRecords, { archive: archived })
  }
  expect(f.control.watcherRecords.view().operations.some(item => operations.includes(item.id))).toBe(false)
  expect(await asked()).toEqual(before)
  // Archived, the room no longer carries the work until the conversation is shown back to it; once Watcher's
  // conversation is read that far back, its cards come back under the same messages.
  expect(room()).toMatchObject({ cards: [], requests: [] })
  f.control.threadDetail(watcherId)
  await expect.poll(async () => { await f.control.watcherRecords.settled(); return room() }).toEqual(shown)
  // Archiving more while that conversation stays shown back brings the newly archived card back too.
  const laterCard = () => steady(cards().filter(item => item.operation.id === laterOperation))
  const laterShown = laterCard()
  expect(laterShown).toMatchObject({ length: 1 })
  expect(await f.control.watcherRecords.archiveWork([laterId], () => ({ archivable: [laterId], held: new Set<string>() }))).toBe(1)
  f.control.threadDetail(watcherId)
  await expect.poll(async () => { await f.control.watcherRecords.settled(); f.control.threadDetail(watcherId); return laterCard() }).toEqual(laterShown)
  // A thread an archived start made is still one Watcher started: a new request's send to it records it so, and Stop all
  // still counts it.
  const nextId = randomUUID()
  await f.control.watcherRecords.update(record => { record.requests.push({ id: nextId, watcher: record.current!.target, rootUserMessageId: `synthetic-next-${nextId}`, state: 'active',
    createdAt: new Date().toISOString(), closedAt: null, participants: [] }) })
  const nextSend = await call('send_to_thread', { requestId: nextId, retryKey: randomUUID(), target: started.target, text: 'Synthetic next follow-up', delivery: 'queue' })
  // Its head is Watcher's own archived send, not the user's, so the watch is not paused and the send goes.
  expect(nextSend).toMatchObject({ status: 'ok' })
  expect(f.control.watcherRecords.view().requests.find(item => item.id === nextId)!.participants.find(item => item.target.threadId === started.target.threadId)?.startedBy).toBe('watcher')
  // Nothing was made again: the request still has its two operations, all archived, and the live record none of them.
  expect((await f.control.watcherRecords.archive!.read({ requests: [requestId] })).operations.filter(item => item.requestId === requestId).map(item => item.id)).toEqual(operations)
  expect(f.control.watcherRecords.view().operations.some(item => item.requestId === requestId)).toBe(false)
  // An archive whose batch cannot be read refuses the retry, rather than take the work for never done and run it again.
  const handle = await open(join(f.root, WATCHER_ARCHIVE_FILE), 'r+')
  await handle.truncate(10); await handle.close()
  expect(await call('send_to_thread', send)).toMatchObject({ status: 'refused', code: 'HISTORY_UNAVAILABLE' })
  expect(await call('read_operation', { operationId: operations[0] })).toMatchObject({ status: 'refused', code: 'HISTORY_UNAVAILABLE' })
})

it('archives a long record after an upgrade without holding Sotto up, keeping it valid and the newest closed work live', async () => {
  const workspace = await workspaceFixture(undefined, { history: true })
  cleanups.push(workspace.remove)
  const f = await agentControlFixture({ directory: workspace.root, host: workspace.host,
    credentialOptions: { mode: 'unavailable' }, control: { historyEnabled: () => true, watcherEnabled: true } })
  const service = new WatcherService({ directory: f.root, host: workspace.host, control: f.control, historyEnabled: () => true })
  const tools = new WatcherToolServer(service)
  workspace.host.useWatcherTools(tools)
  cleanups.push(async () => { service.close(); await tools.close(); f.control.dispose(); await f.control.closed(); await workspace.stop() })
  await f.control.start()
  await f.control.commandShell({ type: 'connect', provider: 'codex' })
  await service.recover()
  const model = f.control.shell().host.models.find(item => item.providerId === 'codex')!
  expect(await service.open({ provider: 'codex', modelId: model.id })).toMatchObject({ status: 'ok' })
  const targets = ['synthetic-worker', 'synthetic-other'].map(threadId => ({ hostId: f.control.hostId()!, threadId }))
  // The owner's record on October 28, 2026: 1,255 requests and 1,126 operations.
  await f.control.watcherRecords.update(record => addWatcherHistory(record, targets, { requests: 1_255, operations: 1_126 }))
  const before = Buffer.byteLength(JSON.stringify(f.control.watcherRecords.view()))
  const started = performance.now()
  await service.archiveSettled()
  const took = performance.now() - started
  const record = f.control.watcherRecords.view()
  expect(() => watcherRecordSchema.parse(record)).not.toThrow()
  expect(record.requests.filter(item => item.state !== 'active')).toHaveLength(WATCHER_LIVE_CLOSED_REQUESTS)
  const after = Buffer.byteLength(JSON.stringify(record))
  expect((await savedWatcherRecord<{ requests: unknown[] }>(f.root))!.requests).toHaveLength(WATCHER_LIVE_CLOSED_REQUESTS)
  if (process.env.SOTTO_PERF_BENCH === '1') console.log(`Watcher's archive migration: ${before} bytes to ${after}, ${Math.round(took)} ms`)
  expect(after).toBeLessThan(before / 4)
})

// #1759, Zach's pick of December 5, 2026: a thread's stop or takeover kept its whole request in the record for good, so
// 861 of 918 older closed requests stayed with their work. The request stays where it was, and its work goes to the archive.
const OLD = '2026-10-01T00:00:00.000Z'
/**
 * Watcher on a Codex workspace with one worker thread the user sent one message in, whose request `participant` (stopped
 * or taken over), with one send, is the oldest of 400 closed ones, so archiving takes its work. `restart` quits Sotto and
 * starts it again on the saved record and archive, with Codex connected again.
 */
async function heldRequest(participant: Partial<WatcherRecord['requests'][number]['participants'][number]>) {
  const workspace = await workspaceFixture(undefined, { history: true })
  cleanups.push(workspace.remove)
  const f = await agentControlFixture({ directory: workspace.root, host: workspace.host,
    credentialOptions: { mode: 'unavailable' }, control: { historyEnabled: () => true, watcherEnabled: true } })
  let control = f.control
  let service = new WatcherService({ directory: f.root, host: workspace.host, control, historyEnabled: () => true })
  let tools = new WatcherToolServer(service)
  workspace.host.useWatcherTools(tools)
  cleanups.push(async () => { service.close(); await tools.close(); control.dispose(); await control.closed(); await workspace.stop() })
  await control.start()
  await control.commandShell({ type: 'connect', provider: 'codex' })
  await service.recover()
  const model = control.shell().host.models.find(item => item.providerId === 'codex')!
  const project = control.shell().host.projects.find(item => item.providerId === 'codex')!
  expect(await service.open({ provider: 'codex', modelId: model.id })).toMatchObject({ status: 'ok' })
  const threadId = randomUUID(), hostId = control.hostId()!, target = { hostId, threadId }
  expect((await control.commandShell({ type: 'create-thread', threadId, projectId: project.id, modelId: model.id,
    title: 'Synthetic worker', runtimeMode: 'approval-required', workingCopy: 'shared' })).error).toBeNull()
  expect((await control.commandShell({ type: 'manual-send', threadId, draftId: randomUUID(), text: 'Synthetic work' })).error).toBeNull()
  const native = (): AgentThread => workspace.adapters.codex.state.threads.find(thread => thread.id === workspace.registry.byThread(threadId)!.sessionId)!
  const emit = async () => { workspace.adapters.codex.emit(); await control.commandShell({ type: 'refresh', provider: 'codex' }) }
  await vi.waitFor(() => expect(native()).toBeDefined())
  const thread = native()
  thread.messages.push({ id: randomUUID(), role: 'assistant', text: 'Synthetic reply', createdAt: new Date().toISOString() })
  thread.lastTurn = { id: thread.messages.findLast(message => message.role === 'user')!.id, status: 'completed' }
  thread.status = 'idle'
  await emit()
  const head = thread.messages.findLast(message => message.role === 'user')!.id
  const held = randomUUID(), operation = randomUUID(), retryKey = randomUUID(), current = control.watcherRecords.view().current!
  await control.watcherRecords.update(record => {
    record.requests.push({ id: held, watcher: current.target, rootUserMessageId: 'synthetic-held-root', state: 'closed', createdAt: OLD, closedAt: OLD,
      participants: [{ target, requestId: held, startedBy: 'watcher', generation: 0, state: 'participating', promptCount: 1, lastUserMessageId: head, ...participant }] })
    record.operations.push({ id: operation, requestId: held, retryKey, digest: '0'.repeat(64), action: 'send', target, generation: 0,
      deliveryState: 'accepted', createdAt: OLD, updatedAt: OLD, receiptId: 'synthetic-receipt', cardId: 'synthetic-card', outcome: 'answered', outcomeAt: OLD })
    addWatcherHistory(record, ['synthetic-other', 'synthetic-more'].map(other => ({ hostId, threadId: other })), { requests: 400, operations: 300 })
  })
  const before = structuredClone(control.watcherRecords.view().requests.find(request => request.id === held)!)
  await service.archiveSettled()
  // The request stays as it was, where it was; its send is in the archive alone.
  expect(control.watcherRecords.view().requests.find(request => request.id === held)).toEqual(before)
  expect(control.watcherRecords.view().operations.some(item => item.requestId === held)).toBe(false)
  expect(control.watcherRecords.archive!.hasOperation(operation)).toBe(true)
  const restart = async () => {
    service.close(); await tools.close(); control.dispose(); await control.closed()
    control = f.create()
    service = new WatcherService({ directory: f.root, host: workspace.host, control, historyEnabled: () => true })
    tools = new WatcherToolServer(service)
    workspace.host.useWatcherTools(tools)
    await control.start()
    await control.commandShell({ type: 'connect', provider: 'codex' })
    await service.recover()
  }
  return { f, threadId, target, held, operation, retryKey, current, native, emit, restart,
    control: () => control, service: () => service, tools: () => tools,
    heldParticipant: () => control.watcherRecords.view().requests.find(request => request.id === held)?.participants[0] }
}

it('keeps a stopped thread\'s hold once its request\'s work is archived, and its takeover line once the user\'s send takes it over', async () => {
  const h = await heldRequest({ automationStopped: true })
  // Its queue still waits for the user's review after Sotto starts again from what it saved, with Codex connected again.
  expect((await savedWatcherRecord<{ requests: { id: string }[] }>(h.f.root))!.requests.some(request => request.id === h.held)).toBe(true)
  await h.restart()
  expect(h.control().watcherRecords.view().operations.some(item => item.requestId === h.held)).toBe(false)
  expect(h.service().preserveUserQueue(h.threadId)).toBe(true)
  // Archiving again offers nothing more of it while it holds the thread.
  await h.service().archiveSettled()
  expect(h.heldParticipant()).toMatchObject({ state: 'participating', automationStopped: true })
  // The user's own command in the thread is that review: the hold ends, and the request draws the takeover line.
  await h.control().commandShell({ type: 'manual-send', threadId: h.threadId, draftId: randomUUID(), text: 'Synthetic review' })
  expect(h.service().preserveUserQueue(h.threadId)).toBe(false)
  await vi.waitFor(() => expect(h.heldParticipant()).toMatchObject({ state: 'taken-over', takeover: { reason: 'user-send' } }))
  const record = h.control().watcherRecords.view()
  expect(watcherTakeovers({ current: record.current, requests: record.requests }).map(line => line.target)).toEqual([h.target])
  expect(() => watcherRecordSchema.parse(record)).not.toThrow()
})

it('takes a held stop over when the user sends in the provider\'s own client, so its queue no longer waits', async () => {
  const h = await heldRequest({ automationStopped: true })
  await h.restart()
  expect(h.service().preserveUserQueue(h.threadId)).toBe(true)
  // The user types in Codex itself: Sotto sees a new user message at the head of the thread.
  h.native().messages.push({ id: randomUUID(), role: 'user', text: 'Synthetic native review', createdAt: new Date().toISOString() })
  await h.emit()
  await vi.waitFor(() => expect(h.service().preserveUserQueue(h.threadId)).toBe(false), { timeout: 15_000 })
  await vi.waitFor(() => expect(h.heldParticipant()).toMatchObject({ state: 'taken-over', takeover: { reason: 'native-user-send' } }))
})

it('fences a thread the user took over once the work of the request that recorded it is archived', async () => {
  const h = await heldRequest({ generation: 1, state: 'taken-over', takeover: { reason: 'user-send', at: OLD } })
  await h.restart()
  // A request the user opens now still cannot reach the thread: the takeover fences it as before.
  const watcher = h.current.target.threadId, earlier = new Set(h.service().state().requests.map(request => request.id))
  expect((await h.control().commandShell({ type: 'manual-send', threadId: watcher, draftId: randomUUID(), text: 'Synthetic Watcher user request' })).error).toBeNull()
  await vi.waitFor(() => expect(h.service().state().requests.find(request => !earlier.has(request.id))).toMatchObject({ state: 'active' }))
  const requestId = h.service().state().requests.find(request => !earlier.has(request.id))!.id
  const refused = (await h.tools().call(watcher, 'send_to_thread', { requestId, retryKey: randomUUID(), target: h.target, delivery: 'now', text: 'Synthetic next step' })).structuredContent
  expect(refused).toMatchObject({ status: 'refused', code: 'THREAD_TAKEN_OVER' })
})

it('knows a held request\'s archived retry keys after a restart, and after the request is archived again once it holds nothing', async () => {
  const h = await heldRequest({ generation: 1, state: 'taken-over', takeover: { reason: 'user-send', at: OLD } })
  await h.restart()
  const watcher = h.current.target.threadId
  const retry = async () => (await h.tools().call(watcher, 'send_to_thread', { requestId: h.held, retryKey: h.retryKey, target: h.target, delivery: 'now', text: 'Synthetic late retry' })).structuredContent
  // A retry key the held request's archived send used is still that send's: another call with it is refused as one.
  expect(await retry()).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })
  // A newer request takes the thread over, so the held one holds nothing and goes, archived again without its send.
  const records = h.control().watcherRecords
  await records.update(record => {
    const newer = record.requests.findLast(request => request.state !== 'active' && request.id !== h.held)!
    newer.participants.push({ target: h.target, requestId: newer.id, startedBy: 'user', generation: 1, state: 'taken-over', promptCount: 0, takeover: { reason: 'user-send', at: new Date().toISOString() } })
  })
  expect(await records.archiveWork([h.held], () => watcherArchiveChoice(records.view()))).toBe(1)
  expect(records.view().requests.some(request => request.id === h.held)).toBe(false)
  await h.restart()
  expect(await retry()).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })
})

it('answers a retry the record still holds from the record, without reading the archive', async () => {
  const h = await heldRequest({ generation: 1, state: 'taken-over', takeover: { reason: 'user-send', at: OLD } })
  // A send under the held request that the record still holds, as after a late outcome, while its archived work cannot be read.
  const retryKey = randomUUID(), at = new Date().toISOString()
  await h.control().watcherRecords.update(record => {
    record.operations.push({ id: randomUUID(), requestId: h.held, retryKey, digest: '1'.repeat(64), action: 'send', target: h.target, generation: 1,
      deliveryState: 'accepted', createdAt: at, updatedAt: at, receiptId: 'synthetic-live-receipt', cardId: 'synthetic-live-card', outcome: 'answered', outcomeAt: at })
  })
  const handle = await open(join(h.f.root, WATCHER_ARCHIVE_FILE), 'r+')
  await handle.truncate(10); await handle.close()
  const retried = (await h.tools().call(h.current.target.threadId, 'send_to_thread', { requestId: h.held, retryKey, target: h.target, delivery: 'now', text: 'Synthetic late retry' })).structuredContent
  expect(retried).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })
})

it('shows a held request as the record has it, never as its archived copy, once its conversation is read back', async () => {
  // A takeover the user made just now, so a read back of Watcher's conversation from its first message places the request.
  const h = await heldRequest({ generation: 1, state: 'taken-over', takeover: { reason: 'user-send', at: new Date(Date.now() + 60_000).toISOString() } })
  const control = h.control(), watcherId = h.current.target.threadId, recall = vi.spyOn(control.watcherRecords.archive!, 'recall')
  expect((await control.commandShell({ type: 'manual-send', threadId: watcherId, draftId: randomUUID(), text: 'Synthetic Watcher user request' })).error).toBeNull()
  await control.command({ type: 'observe-threads', threadIds: [watcherId] })
  await control.commandShell({ type: 'refresh', provider: 'codex' })
  await expect.poll(() => control.watcherSnapshot().threads.find(item => item.id === watcherId)?.messages.length ?? 0).toBeGreaterThan(0)
  control.threadDetail(watcherId)
  await expect.poll(async () => { await control.watcherRecords.settled(); return recall.mock.results.length }).toBeGreaterThan(0)
  await control.watcherRecords.settled()
  // The archive gives back its copy of the request, and the room carries the record's alone.
  expect((await recall.mock.results[0]!.value as { requests: { id: string }[] }).requests.some(item => item.id === h.held)).toBe(true)
  expect(control.watcherRecords.recalledWork().requests.some(item => item.id === h.held)).toBe(false)
  expect(h.service().state().recalled?.requests.some(item => item.id === h.held) ?? false).toBe(false)
  expect(h.service().state().requests.filter(item => item.id === h.held)).toHaveLength(1)
  // A watch takes the thread back, which clears the takeover in the record: no line for it shows from the archive either.
  await control.watcherRecords.update(record => {
    for (const participant of record.requests.find(item => item.id === h.held)!.participants) { participant.state = 'participating'; delete participant.takeover }
  })
  const state = h.service().state()
  expect(recalledConversation(state.recalled, state.current?.target)?.takeovers.filter(line => line.target.threadId === h.threadId) ?? []).toEqual([])
  expect(watcherTakeovers({ current: state.current, requests: state.requests }).filter(line => line.target.threadId === h.threadId)).toEqual([])
})

it('reads a conversation back again when a request it left out for the record leaves the record without another batch', async () => {
  const h = await heldRequest({ generation: 1, state: 'taken-over', takeover: { reason: 'user-send', at: new Date(Date.now() + 60_000).toISOString() } })
  const control = h.control(), records = control.watcherRecords, watcherId = h.current.target.threadId
  expect((await control.commandShell({ type: 'manual-send', threadId: watcherId, draftId: randomUUID(), text: 'Synthetic Watcher user request' })).error).toBeNull()
  await control.command({ type: 'observe-threads', threadIds: [watcherId] })
  await control.commandShell({ type: 'refresh', provider: 'codex' })
  await expect.poll(() => control.watcherSnapshot().threads.find(item => item.id === watcherId)?.messages.length ?? 0).toBeGreaterThan(0)
  // A newer request takes the thread over, so the held one holds nothing; its batch is written while the record keeps it.
  await records.update(record => {
    const newer = record.requests.findLast(request => request.state !== 'active' && request.id !== h.held)!
    newer.participants.push({ target: h.target, requestId: newer.id, startedBy: 'user', generation: 1, state: 'taken-over', promptCount: 0, takeover: { reason: 'user-send', at: new Date().toISOString() } })
  })
  expect(await records.archiveWork([h.held], () => ({ archivable: [], held: new Set<string>() }))).toBe(0)
  const recall = vi.spyOn(records.archive!, 'recall')
  control.threadDetail(watcherId)
  await expect.poll(async () => { await records.settled(); return recall.mock.results.length }).toBeGreaterThan(0)
  await records.settled()
  expect(records.recalledWork().requests.some(item => item.id === h.held)).toBe(false)
  // The record lets it go, with nothing more written: the conversation is read again and shows it from the archive.
  expect(await records.archiveWork([h.held], () => watcherArchiveChoice(records.view()))).toBe(1)
  await expect.poll(async () => { control.threadDetail(watcherId); await records.settled(); return records.recalledWork().requests.some(item => item.id === h.held) }).toBe(true)
})

it('releases from the record only what the archive still holds when Keep local history goes off part-way through archiving', async () => {
  const workspace = await workspaceFixture(undefined, { history: true })
  cleanups.push(workspace.remove)
  let history = true
  const f = await agentControlFixture({ directory: workspace.root, host: workspace.host,
    credentialOptions: { mode: 'unavailable' }, control: { historyEnabled: () => history, watcherEnabled: true } })
  const service = new WatcherService({ directory: f.root, host: workspace.host, control: f.control, historyEnabled: () => history })
  const tools = new WatcherToolServer(service)
  workspace.host.useWatcherTools(tools)
  cleanups.push(async () => { service.close(); await tools.close(); f.control.dispose(); await f.control.closed(); await workspace.stop() })
  await f.control.start()
  await f.control.commandShell({ type: 'connect', provider: 'codex' })
  await service.recover()
  const model = f.control.shell().host.models.find(item => item.providerId === 'codex')!
  expect(await service.open({ provider: 'codex', modelId: model.id })).toMatchObject({ status: 'ok' })
  const targets = ['synthetic-worker', 'synthetic-other'].map(threadId => ({ hostId: f.control.hostId()!, threadId }))
  // Watcher's own archiving is held off, so this test's is the only one (#1780): the history below is due for it, and its
  // batches would reach the spy and race the test's own.
  vi.spyOn(service as unknown as { archiveWhenDue(): void }, 'archiveWhenDue').mockImplementation(() => undefined)
  await f.control.watcherRecords.update(record => addWatcherHistory(record, targets, { requests: WATCHER_LIVE_CLOSED_REQUESTS + 100, operations: WATCHER_LIVE_CLOSED_REQUESTS + 100 }))
  const ids = f.control.watcherRecords.view().requests.slice(0, 100).map(item => item.id)
  const archive = f.control.watcherRecords.archive!
  const append = archive.append.bind(archive)
  let batches = 0
  vi.spyOn(archive, 'append').mockImplementation(async work => {
    await append(work)
    if (++batches === 1) { history = false; await archive.privacyChanged() }
  })
  expect(await f.control.watcherRecords.archiveWork(ids, () => ({ archivable: ids, held: new Set<string>() }))).toBe(100)
  expect(batches).toBe(2)
  const live = new Set(f.control.watcherRecords.view().requests.map(item => item.id))
  for (const id of ids.filter(item => !live.has(item))) expect.soft(archive.holds(id), id).toBe(true)
  expect((await archive.read({ requests: [ids[0]!] })).requests.map(item => item.id)).toContain(ids[0])
})

it('archives a request again as it now stands when it changed after an earlier archiving, before the record lets go of it', async () => {
  const workspace = await workspaceFixture(undefined, { history: true })
  cleanups.push(workspace.remove)
  const f = await agentControlFixture({ directory: workspace.root, host: workspace.host,
    credentialOptions: { mode: 'unavailable' }, control: { historyEnabled: () => true, watcherEnabled: true } })
  const service = new WatcherService({ directory: f.root, host: workspace.host, control: f.control, historyEnabled: () => true })
  const tools = new WatcherToolServer(service)
  workspace.host.useWatcherTools(tools)
  cleanups.push(async () => { service.close(); await tools.close(); f.control.dispose(); await f.control.closed(); await workspace.stop() })
  await f.control.start()
  await f.control.commandShell({ type: 'connect', provider: 'codex' })
  await service.recover()
  const model = f.control.shell().host.models.find(item => item.providerId === 'codex')!
  expect(await service.open({ provider: 'codex', modelId: model.id })).toMatchObject({ status: 'ok' })
  const targets = ['synthetic-worker', 'synthetic-other'].map(threadId => ({ hostId: f.control.hostId()!, threadId }))
  // Watcher's own archiving is held off, as in the test above (#1780, #2623): the history below is due for it, and a batch of
  // its could archive the request, or let it go, around the takeover this test scripts.
  vi.spyOn(service as unknown as { archiveWhenDue(): void }, 'archiveWhenDue').mockImplementation(() => undefined)
  await f.control.watcherRecords.update(record => addWatcherHistory(record, targets, { requests: WATCHER_LIVE_CLOSED_REQUESTS + 60, operations: WATCHER_LIVE_CLOSED_REQUESTS + 60 }))
  const id = f.control.watcherRecords.view().requests[0]!.id
  const archive = f.control.watcherRecords.archive!
  const append = archive.append.bind(archive)
  let first = true
  // While the first archiving writes it, the user takes the request's thread over; that archiving keeps it live.
  vi.spyOn(archive, 'append').mockImplementation(async work => {
    await append(work)
    if (!first) return
    first = false
    await f.control.watcherRecords.update(record => {
      const participant = record.requests.find(item => item.id === id)!.participants[0]!
      participant.state = 'taken-over'; participant.takeover = { reason: 'user-send', at: new Date().toISOString() }
    })
  })
  expect(await f.control.watcherRecords.archiveWork([id], () => ({ archivable: [], held: new Set<string>() }))).toBe(0)
  // Later it may go: it goes as it now stands, takeover and all.
  expect(await f.control.watcherRecords.archiveWork([id], () => ({ archivable: [id], held: new Set<string>() }))).toBe(1)
  const archived = (await archive.read({ requests: [id] })).requests.find(item => item.id === id)!
  expect(archived.participants[0]).toMatchObject({ state: 'taken-over', takeover: { reason: 'user-send' } })
  expect(await archive.recall({ threadId: f.control.watcherRecords.view().current!.target.threadId, ids: new Set([archived.rootUserMessageId]), from: archived.createdAt }))
    .toMatchObject({ requests: [{ id, participants: [{ state: 'taken-over' }, {}] }] })
})

it("saves a paired desktop's archived work with Keep local history off, apart from this computer's own, and answers for it after a restart (#1759)", async () => {
  const workspace = await workspaceFixture(undefined, { history: true })
  cleanups.push(workspace.remove)
  const f = await agentControlFixture({ directory: workspace.root, host: workspace.host,
    credentialOptions: { mode: 'unavailable' }, control: { historyEnabled: () => false, watcherEnabled: true } })
  let control = f.control
  cleanups.push(async () => { control.dispose(); await control.closed(); await workspace.stop() })
  await control.start()
  const hostId = control.hostId()!, targets = ['synthetic-worker', 'synthetic-other'].map(threadId => ({ hostId, threadId }))
  const master = { target: { hostId: randomUUID(), threadId: randomUUID() }, projectId: 'synthetic-project', provider: 'codex' as const, creationOperationId: randomUUID(), createdAt: new Date().toISOString() }
  await control.watcherRecords.update(record => {
    addWatcherHistory(record, targets, { requests: 120, operations: 120 }, master.target)
    // Every other request was a paired desktop's, interleaved with this computer's own as they came.
    record.requests.forEach((request, index) => { if (index % 2 === 0) request.remoteOrigin = { clientId: 'synthetic-desktop', master, creationOperationId: master.creationOperationId, ceiling: 'approval-required' } })
  })
  const requests = control.watcherRecords.view().requests, ids = requests.map(request => request.id)
  const desktop = requests.filter(request => request.remoteOrigin).map(request => request.id), own = ids.filter(id => !desktop.includes(id))
  const receipts = new Map(control.watcherRecords.view().operations.filter(operation => desktop.includes(operation.requestId)).map(operation => [operation.id, operation.receiptId] as const))
  expect(await control.watcherRecords.archiveWork(ids, () => ({ archivable: ids, held: new Set<string>() }))).toBe(120)
  expect(control.watcherRecords.view().requests).toEqual([])
  // On disk, only the desktop's work, in batches of its own; this computer's is held in memory for this run.
  const saved = (await readFile(join(f.root, WATCHER_ARCHIVE_FILE), 'utf8')).split('\n').filter(Boolean)
    .flatMap(line => (JSON.parse(line) as { requests: { id: string }[] }).requests.map(request => request.id))
  expect(saved.sort()).toEqual([...desktop].sort())
  expect(own.every(id => control.watcherRecords.archive!.hasRequest(id))).toBe(true)
  // After a restart with history off, every receipt of the desktop's is there as it was, and nothing of this computer's.
  control.dispose(); await control.closed()
  control = f.create(); await control.start()
  const archive = control.watcherRecords.archive!
  await archive.ready()
  expect(own.some(id => archive.hasRequest(id))).toBe(false)
  const read = await archive.read({ operations: [...receipts.keys()] })
  expect(new Map(read.operations.map(operation => [operation.id, operation.receiptId] as const))).toEqual(receipts)
})

it('archives nothing and keeps the record whole where Watcher is off', async () => {
  const workspace = await workspaceFixture(undefined, { history: true })
  cleanups.push(workspace.remove)
  const f = await agentControlFixture({ directory: workspace.root, host: workspace.host,
    credentialOptions: { mode: 'unavailable' }, control: { historyEnabled: () => true, watcherEnabled: false } })
  cleanups.push(async () => { f.control.dispose(); await f.control.closed(); await workspace.stop() })
  await f.control.start()
  const hostId = f.control.hostId() ?? randomUUID()
  f.control.watcherRecords.mutate(record => addWatcherHistory(record, [{ hostId, threadId: 'synthetic-worker' }, { hostId, threadId: 'synthetic-other' }], { requests: 400, operations: 400 }, { hostId, threadId: 'earlier-watcher' }))
  expect(await f.control.watcherRecords.archiveWork(f.control.watcherRecords.view().requests.slice(0, 100).map(item => item.id), () => ({ archivable: [], held: new Set<string>() }))).toBe(0)
  f.control.dispose(); await f.control.closed()
  expect((await savedWatcherRecord<{ requests: unknown[] }>(f.root))!.requests).toHaveLength(400)
  expect(await readdir(f.root)).not.toContain(WATCHER_ARCHIVE_FILE)
})

it("reads no more of Watcher's file for its identity check however much closed work Watcher has archived", async () => {
  /** The bytes the identity check parses after a save, once Watcher has done `requests` requests of work. */
  const checked = async (requests: number): Promise<number> => {
    const workspace = await workspaceFixture(undefined, { history: true })
    cleanups.push(workspace.remove)
    const f = await agentControlFixture({ directory: workspace.root, host: workspace.host,
      credentialOptions: { mode: 'unavailable' }, control: { historyEnabled: () => true, watcherEnabled: true } })
    const service = new WatcherService({ directory: f.root, host: workspace.host, control: f.control, historyEnabled: () => true })
    const tools = new WatcherToolServer(service)
    workspace.host.useWatcherTools(tools)
    cleanups.push(async () => { service.close(); await tools.close(); f.control.dispose(); await f.control.closed(); await workspace.stop() })
    await f.control.start()
    await f.control.commandShell({ type: 'connect', provider: 'codex' })
    await service.recover()
    const model = f.control.shell().host.models.find(item => item.providerId === 'codex')!
    expect(await service.open({ provider: 'codex', modelId: model.id })).toMatchObject({ status: 'ok' })
    const targets = ['synthetic-worker', 'synthetic-other'].map(threadId => ({ hostId: f.control.hostId()!, threadId }))
    await f.control.watcherRecords.update(record => addWatcherHistory(record, targets, { requests, operations: requests }))
    await service.archiveSettled()
    const profiles = new WatcherLaunchProfiles(f.root, () => f.control.hostId(), () => undefined, true)
    expect(await profiles.retainedThreadIds()).toContain(service.state().current!.target.threadId)
    return Buffer.byteLength(await readFile(join(f.root, WATCHER_RECORD_FILE), 'utf8'))
  }
  const few = await checked(WATCHER_LIVE_CLOSED_REQUESTS + 50), many = await checked(WATCHER_LIVE_CLOSED_REQUESTS + 2_000)
  expect(many).toBeLessThan(few * 1.05)
}, 120_000)
