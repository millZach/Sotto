// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WatcherService } from '../../src/main/agents/watcher'
import { WatcherToolServer } from '../../src/main/agents/watcherTools'
import { WatcherPhoneService } from '../../src/main/agents/watcherPhone'
import { UsageService } from '../../src/main/agents/usageService'
import { LocalHostService } from '../../src/main/agents/hostService'
import { PairedClients } from '../../src/main/agents/pairing'
import { startSocketServer } from '../../src/host/socketServer'
import { watcherPhoneMachinesResultSchema, watcherPhoneResultSchema, watcherPhoneSendResultSchema, watcherPhoneStateSchema, type WatcherPhoneState } from '../../src/shared/watcherPhone'
import { withWatcherPhonePartsPutBack, type WatcherPhoneWireParts } from '../../src/shared/keptParts'
import { hostReceiptSchema } from '../../src/shared/hostProtocol'
import type { AgentMessage } from '../../src/shared/agents'
import { WATCHER_STOP_ALL_PREVIEW_LIMIT } from '../../src/shared/watcherRoom'
import { workspaceFixture } from '../fixtures/workspaceFixture'
import { agentControlFixture } from '../fixtures/agentControlFixture'
import { rawPeer } from '../fixtures/rawHostPeer'
import { iphoneAccepts } from '../fixtures/iphoneAccepts.mjs'
import { deferred } from '../fixtures/deferred'
import { PIXEL_PNG } from '../fixtures/stagedImages'
import { watcherRequestLine, watcherRequestNote } from '../../src/main/agents/watcherRequestNote'
import { watcherQuestionRequestId, WATCHER_QUESTION_FIELD } from '../../src/shared/watcherQuestions'

const GIB = 1024 ** 3
/** This computer as its host facts read it: busy, with memory to spare (#1032). */
const MACHINE_REPORT = { facts: { observedAt: new Date().toISOString(), os: { family: 'linux' as const, name: 'Omarchy', version: null }, architecture: 'x64',
  totalMemoryBytes: 64 * GIB, freeMemoryBytes: null, logicalCpuCount: 24 }, runningThreads: 0, placedNotStarted: 0,
  get load() { const at = new Date().toISOString(); return { observedAt: at, windowMs: 2_000, cpuBusyPercent: 93, loadAverage: null, availableMemoryBytes: 41 * GIB,
    windowStartAvailableMemoryBytes: 41 * GIB, memoryPressurePercent: null } } }
const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
/** `steers`: Watcher's provider takes a steer into its running turn, as Codex and Claude Code do and Grok Build does not. */
/** `writingClock`: the monotonic clock the listener times a phone's Watcher window on. */
async function fixture(phoneFeature = true, usageEnabled = false, steers = false, machines = false, writingClock?: () => number, files = false) {
  const workspace = await workspaceFixture()
  cleanups.push(workspace.remove)
  if (steers) workspace.adapters.codex.state.capabilities.steer = true
  const usage = usageEnabled ? new UsageService({ directory: workspace.root, host: workspace.host,
    acceptedPromptIdentities: identities => workspace.host.recordedUserMessages(identities) }) : undefined
  usage?.start()
  let canAnswer = false
  const f = await agentControlFixture({ directory: workspace.root, host: workspace.host, credentialOptions: { mode: 'unavailable' },
    control: { watcherEnabled: true, ...(usage ? { usage } : {}), ...(files ? { attachAnyFile: true } : {}), authority: { authorizes: () => ({ allowed: false, reason: 'no-policy' }),
      mayGrant: client => ({ allowed: client.transport === 'ipc' || canAnswer, reason: 'paired-client' }) } } })
  const watcher = new WatcherService({ directory: workspace.root, host: workspace.host, control: f.control, historyEnabled: () => true,
    ...machines ? { crossMachine: true, machineFacts: async () => MACHINE_REPORT, workerMachine: () => 'this-computer' as const } : {} })
  const tools = new WatcherToolServer(watcher); workspace.host.useWatcherTools(tools)
  cleanups.push(async () => { watcher.close(); await tools.close(); f.control.dispose(); await f.control.closed(); usage?.close(); await workspace.stop() })
  await f.control.start(); await f.control.commandShell({ type: 'connect', provider: 'codex' })
  await watcher.recover()
  const model = f.control.shell().host.models.find(row => row.providerId === 'codex')!
  const project = f.control.shell().host.projects.find(row => row.providerId === 'codex')!
  expect(await watcher.open({ provider: 'codex', modelId: model.id })).toMatchObject({ status: 'ok' })
  const target = watcher.state().current!.target
  const phone = new WatcherPhoneService(f.control, watcher, machines)
  const service = new LocalHostService({ control: f.control, ...(phoneFeature ? { watcherPhone: phone } : {}), ...(files ? { fileStaging: true } : {}) })
  const pairing = new PairedClients(workspace.root); await pairing.load()
  const server = await startSocketServer({ service, pairing, admin: false, mayAnswer: () => canAnswer, ...writingClock ? { watcherWritingClock: writingClock } : {} })
  cleanups.push(() => server.close())
  const pair = async (accepts: string[] = ['watcher-phone', 'watcher-phone-stop-all']) => {
    const paired = await pairing.redeem(pairing.issuePairingCode().code, 'Synthetic phone')
    const session = pairing.signSession(paired.clientId, Date.now())
    const peer = await rawPeer(server.descriptor.port, session); cleanups.push(async () => peer.frames.close())
    const hello = await peer.call('hello', { op: 'hello', accepts })
    return { ...peer, paired, hello }
  }
  const native = (threadId: string) => workspace.adapters.codex.state.threads.find(row => row.id === workspace.registry.byThread(threadId)!.sessionId)!
  const finish = async (threadId: string) => { native(threadId).status = 'idle'; workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' }) }
  const start = async () => {
    const result = await watcher.invoke(target.threadId, 'start_thread', { requestId: watcher.state().requests.at(-1)!.id,
      retryKey: randomUUID(), project: { hostId: target.hostId, projectId: project.id }, modelId: model.id,
      title: 'Synthetic worker', workingCopy: { kind: 'shared' }, firstPrompt: 'Synthetic worker request' }) as { status: string; target: typeof target }
    expect(result.status).toBe('ok'); return result.target
  }
  return { ...f, workspace, watcher, phone, target, service, pairing, server, pair, native, finish, start, usage,
    canAnswer: (value: boolean) => { canAnswer = value }, send: (clientId: string, draftId = randomUUID(), text = 'Synthetic phone request', delivery?: 'steer') => ({ op: 'watcher-phone-send',
      request: { origin: { kind: 'phone', hostId: target.hostId, clientId }, target, draftId, text, ...(delivery ? { delivery } : {}) } }) }
}

it('keeps the catalog of each phone on usable models on its own revision when Watcher names a model only one is sent', async () => {
  const f = await fixture()
  // A model the provider no longer offers, which only Watcher's next turn names: a phone with Watcher's page keeps it in
  // its catalog and one without does not, so the two are sent different catalogs (ADR-0028, November 1 part 2).
  const codex = f.workspace.adapters.codex
  codex.state.models.push({ ...codex.state.models[0]!, id: 'synthetic-retired', name: 'Synthetic retired', ready: false })
  codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  const retired = f.control.shell().host.models.find(model => model.name === 'Synthetic retired')!
  expect(retired.ready).toBe(false)
  // Watcher is working, so a model chosen for its next turn waits on its page.
  vi.spyOn(f.watcher as unknown as { restsForNextTurn(): boolean }, 'restsForNextTurn').mockReturnValue(false)
  ;(f.watcher as unknown as { nextTurn: unknown }).nextTurn = { threadId: f.target.threadId, options: { modelId: retired.id, reasoningEffort: null } }
  expect(f.phone.state(false).nextTurnOptions?.modelId).toBe(retired.id)
  type Host = { models?: { id: string }[]; modelsRevision?: number }
  const watching = await f.pair(['watcher-phone', 'usable-models', 'model-catalog-revision'])
  const plain = await f.pair(['usable-models', 'model-catalog-revision'])
  const helloHost = (peer: typeof plain) => (peer.hello as { result: { shell: { host: Host } } }).result.shell.host
  expect(helloHost(watching).models!.map(model => model.id)).toContain(retired.id)
  expect(helloHost(plain).models!.map(model => model.id)).not.toContain(retired.id)
  type Push = { event?: string; state?: { host: Host; configuration: { projectsDirectory?: string } } }
  const pushes = (peer: typeof plain) => (peer.messages as Push[]).filter(message => message.event === 'shell')
  // Each change reaches both phones; neither is sent its catalog again, since neither catalog changed.
  for (const directory of ['synthetic-one', 'synthetic-two', 'synthetic-three']) {
    await f.control.commandShell({ type: 'configure', patch: { projectsDirectory: directory } })
    for (const peer of [watching, plain]) await expect.poll(() => pushes(peer).some(push => push.state?.configuration.projectsDirectory === directory)).toBe(true)
  }
  for (const peer of [watching, plain]) {
    expect(pushes(peer).filter(push => push.state?.host.models !== undefined)).toEqual([])
    expect(new Set(pushes(peer).map(push => push.state?.host.modelsRevision))).toEqual(new Set([helloHost(peer).modelsRevision]))
  }
})

it('offers phone Watcher only on its desktop listener and leaves old phones ordinary workers without misleading master rows or events', async () => {
  const f = await fixture(), old = await f.pair([]), current = await f.pair()
  expect(old.hello).toMatchObject({ ok: true, result: { features: expect.arrayContaining(['watcher-phone', 'watcher-phone-stop-all']) } })
  const oldShell = (old.hello.result as { shell: { watcher?: unknown; host: { threads: { id: string }[] } } }).shell
  expect(oldShell.watcher).toBeUndefined(); expect(oldShell.host.threads.some(row => row.id === f.target.threadId)).toBe(false)
  expect((old.hello.result as { shell: { host: { projects: { id: string }[] } } }).shell.host.projects.some(project => project.id === f.watcher.state().current!.projectId)).toBe(false)
  expect(await old.call('no-opt', { op: 'watcher-phone-read' })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  expect(await old.call('hidden-detail', { op: 'detail', threadId: f.target.threadId })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  const read = await current.call('read', { op: 'watcher-phone-read' })
  expect(watcherPhoneResultSchema.parse(read.result)).toMatchObject({ status: 'ok', state: { current: { target: f.target }, inFlight: 0, inFlightLimit: 8 } })
  const admin = await startSocketServer({ service: f.service, pairing: f.pairing }); cleanups.push(() => admin.close())
  expect(admin.descriptor.features).not.toContain('watcher-phone')
  const stable = await fixture(false), stablePhone = await stable.pair()
  expect(stable.server.descriptor.features).not.toContain('watcher-phone')
  expect(await stablePhone.call('stable-read', { op: 'watcher-phone-read' })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  expect(stable.watcher.state().current).not.toBeNull()
})

it('admits a paired phone origin without an answers grant, keeps the computer defaults, deduplicates its exact draft and refuses forged or retired origins', async () => {
  const f = await fixture(), peer = await f.pair(), packet = f.send(peer.paired.clientId)
  const sent = await peer.call('send', packet)
  expect(watcherPhoneSendResultSchema.parse(sent.result)).toMatchObject({ status: 'ok' })
  expect(f.control.watcherRecords.copy().requests.at(-1)?.phoneOrigin).toEqual(packet.request.origin)
  expect(f.phone.state(false).conversation.messages[0]?.text).toBe(packet.request.text)
  // The provider receives the phone's words as typed; the request rides beside them.
  expect(f.native(f.target.threadId).messages[0]?.text).toBe(packet.request.text)
  expect(f.workspace.adapters.codex.commands.findLast(row => row.type === 'send')).toMatchObject({ text: packet.request.text,
    watcherRequestNote: expect.stringContaining(f.watcher.state().requests.at(-1)!.id) })
  expect(await peer.call('receipt', { op: 'receipt', commandId: 'send' })).toMatchObject({ ok: true, result: { status: 'completed' } })
  expect(f.phone.state(false).draftDeliveries).toEqual(expect.arrayContaining([{ draftId: packet.request.draftId, status: 'accepted' }]))
  const roots = f.watcher.state().requests.length
  expect(await peer.call('send-again', packet)).toMatchObject({ ok: true, result: { status: 'ok' } })
  expect(f.watcher.state().requests).toHaveLength(roots)
  const worker = await f.start(); expect(f.workspace.adapters.codex.commands.findLast(row => row.type === 'create-thread')).toMatchObject({ runtimeMode: 'approval-required' })
  expect(await peer.call('forged', f.send('another-phone'))).toMatchObject({ ok: true, result: { status: 'refused', code: 'INVALID_INPUT' } })
  expect(await peer.call('wrong-host', { ...packet, request: { ...packet.request, origin: { ...packet.request.origin, hostId: randomUUID() } } })).toMatchObject({ ok: true, result: { status: 'refused' } })
  expect(await peer.call('retired', { ...packet, request: { ...packet.request, target: worker } })).toMatchObject({ ok: true, result: { status: 'refused', code: 'TARGET_CHANGED' } })
  expect(await peer.call('generic', { op: 'command', command: { type: 'manual-send', threadId: f.target.threadId, text: 'Synthetic forged generic' } })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
})

it('shows phone instructions as typed: without the footer main once appended, and with a note the user typed', async () => {
  const f = await fixture(), peer = await f.pair()
  await peer.call('send', f.send(peer.paired.clientId)); await f.finish(f.target.threadId)
  const older = f.watcher.state().requests.at(-1)!
  // An instruction saved before the request note, with the footer main appended for its own request.
  const footer = `\n\n[Sotto Watcher request: ${older.id}. Local host: ${f.target.hostId}. Use this requestId for sotto_threads mutations. `
    + `Known project IDs: native:claude:project:${randomUUID()}. Call list_projects for choices.]`
  const typed = 'Synthetic older phone instruction'
  f.native(f.target.threadId).messages.find(row => row.id === older.rootUserMessageId)!.text = typed + footer
  // Saved before display proofs, so it carries none.
  await f.control.watcherRecords.update(record => { delete record.requests.find(request => request.id === older.id)!.displayPrompt })
  // A later instruction in which the user typed an example note of their own.
  const example = `Explain this example:\n\n[Sotto Watcher request: ${randomUUID()}. Local host: ${f.target.hostId}. Use this requestId for sotto_threads changes made for this message.]`
  await peer.call('send-example', f.send(peer.paired.clientId, randomUUID(), example)); await f.finish(f.target.threadId)
  const later = f.watcher.state().requests.at(-1)!
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  const text = (id: string) => f.phone.state(false).conversation.messages.find(row => row.id === id)?.text
  await vi.waitFor(() => expect(text(older.rootUserMessageId)).toBe(typed))
  expect(text(later.rootUserMessageId)).toBe(example)
  const read = await peer.call('read', { op: 'watcher-phone-read' })
  expect(watcherPhoneResultSchema.parse(read.result)).toMatchObject({ status: 'ok', state: { conversation: { messages: expect.arrayContaining([
    expect.objectContaining({ id: older.rootUserMessageId, text: typed }), expect.objectContaining({ id: later.rootUserMessageId, text: example })]) } } })
  expect(JSON.stringify(read.result)).not.toContain('Use this requestId for sotto_threads mutations')
})

it('counts accepted paired phone instructions as user prompts while keeping actual Watcher operations separate', async () => {
  const f = await fixture(true, true), peer = await f.pair()
  const text = 'Synthetic private phone instruction', packet = f.send(peer.paired.clientId, randomUUID(), text)
  expect(await peer.call('phone-user', packet)).toMatchObject({ ok: true, result: { status: 'ok' } })
  expect(f.control.watcherRecords.copy().requests.at(-1)?.phoneOrigin).toEqual(packet.request.origin)
  expect(f.phone.state(false).conversation.messages.some(message => message.text === text)).toBe(true)
  expect(f.native(f.target.threadId).messages.filter(message => message.role === 'user')).toHaveLength(1)
  expect((await f.usage!.read()).activity!.totals.prompts).toEqual({ user: 1, watcher: 0, wakeUp: 0, total: 1, steered: 0 })
  expect(await peer.call('same-phone-draft', packet)).toMatchObject({ ok: true, result: { status: 'ok' } })
  expect(f.native(f.target.threadId).messages.filter(message => message.role === 'user')).toHaveLength(1)
  expect((await f.usage!.read()).activity!.totals.prompts.total).toBe(1)

  const worker = await f.start()
  expect((await f.usage!.read()).activity!.totals.prompts).toEqual({ user: 1, watcher: 1, wakeUp: 0, total: 2, steered: 0 })
  await f.finish(worker.threadId)
  expect(await f.watcher.invoke(f.target.threadId, 'send_to_thread', { target: worker,
    requestId: f.watcher.state().requests.at(-1)!.id, retryKey: randomUUID(), text: 'Synthetic private Watcher follow-up', delivery: 'now' }))
    .toMatchObject({ status: 'ok' })
  expect((await f.usage!.read()).activity!.totals.prompts).toEqual({ user: 1, watcher: 2, wakeUp: 0, total: 3, steered: 0 })

  const ordinary = f.control.shell().host.threads.find(thread => thread.providerId === 'codex'
    && thread.id !== worker.threadId && thread.id !== f.target.threadId)!
  expect((await f.control.commandShell({ type: 'manual-send', threadId: ordinary.id,
    draftId: randomUUID(), text: 'Synthetic private desktop instruction' })).error).toBeNull()
  const read = await f.usage!.read()
  expect(read).toMatchObject({ status: 'ready', persistence: 'saved' })
  expect(read.activity!.totals.prompts).toEqual({ user: 2, watcher: 2, wakeUp: 0, total: 4, steered: 0 })
  const db = new DatabaseSync(join(f.workspace.root, 'usage.sqlite'), { readOnly: true })
  try {
    const rows = db.prepare('SELECT * FROM prompt_rows').all()
    expect(rows).toHaveLength(4)
    expect(JSON.stringify(rows)).not.toContain('Synthetic private')
    expect(rows.filter(row => row.thread_id === f.target.threadId)).toMatchObject([{ kind: 'user', model_id: ordinary.modelId }])
  } finally { db.close() }
})

it('does not attach an old receipt to an assistant reply after a later user instruction', async () => {
  const f = await fixture(), peer = await f.pair(); await peer.call('first', f.send(peer.paired.clientId)); await f.start()
  const firstRequest = f.watcher.state().requests.at(-1)!.id
  await f.finish(f.target.threadId); await peer.call('second', f.send(peer.paired.clientId, randomUUID(), 'Synthetic later instruction'))
  f.native(f.target.threadId).messages.push({ id: 'later-reply', role: 'assistant', text: 'Synthetic later reply', createdAt: new Date(Date.now() + 1_000).toISOString() })
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(f.phone.state(false).receiptGroups.find(row => row.requestId === firstRequest)?.replyMessageId).toBeNull()
})

it('uses the computer default even when the phone cannot answer and queues behind Watcher’s card without answering it', async () => {
  const f = await fixture(), peer = await f.pair()
  f.workspace.adapters.codex.state.models[0]!.runtimeModes = ['approval-required', 'auto-accept-edits']
  f.workspace.adapters.codex.emit()
  await f.control.commandShell({ type: 'configure', patch: { newThreadRuntimeMode: 'auto-accept-edits' } })
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  await peer.call('send', f.send(peer.paired.clientId)); await f.start()
  expect(f.workspace.adapters.codex.commands.findLast(row => row.type === 'create-thread')).toMatchObject({ runtimeMode: 'auto-accept-edits' })
  f.native(f.target.threadId).requests = [{ id: 'watcher-question', kind: 'question', text: 'Synthetic question', options: [] }]
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  const before = f.workspace.adapters.codex.commands.length
  const queued = f.send(peer.paired.clientId)
  expect(await peer.call('queued-send', queued)).toMatchObject({ ok: true, result: { status: 'ok' } })
  expect(f.control.watcherFollowups(f.target.threadId)).toEqual([expect.objectContaining({ draftId: queued.request.draftId, text: queued.request.text, status: 'queued' })])
  expect(f.native(f.target.threadId).requests).toEqual([{ id: 'watcher-question', kind: 'question', text: 'Synthetic question', options: [] }])
  expect(f.workspace.adapters.codex.commands).toHaveLength(before)
})

it('projects grouped replies with one row per thread and keeps remote owning cards separate from the ordinary local list', async () => {
  const f = await fixture(), peer = await f.pair(); await peer.call('send', f.send(peer.paired.clientId)); const worker = await f.start()
  await f.finish(worker.threadId)
  await f.watcher.invoke(f.target.threadId, 'send_to_thread', { target: worker, requestId: f.watcher.state().requests.at(-1)!.id,
    retryKey: randomUUID(), text: 'Synthetic follow-up', delivery: 'now' })
  const reply = { id: 'reply', role: 'assistant' as const, text: 'Synthetic receipt reply', createdAt: '2026-10-11T10:00:00.000Z' }
  f.native(f.target.threadId).messages[0]!.createdAt = '2026-10-11T09:59:00.000Z'
  f.native(f.target.threadId).messages.push(reply)
  await f.control.watcherRecords.update(record => { for (const operation of record.operations) operation.createdAt = '2026-10-11T10:00:01.000Z' })
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  const page = f.phone.state(false)
  expect(page.receiptGroups).toHaveLength(1)
  expect(page.receiptGroups[0]).toMatchObject({ replyMessageId: 'reply', rows: [{ target: worker, action: 'send' }] })
  const remoteId = randomUUID(), remoteTarget = { hostId: remoteId, threadId: 'remote-worker' }
  const remoteSnapshot = { ...f.control.watcherSnapshot(), hostId: remoteId, threads: [{ ...f.control.watcherSnapshot().threads.find(row => row.id === worker.threadId)!,
    id: remoteTarget.threadId, hostId: remoteId, providerId: 'claude' as const, title: 'Forge worker', requests: [{ id: 'remote-question', kind: 'question' as const, text: 'Synthetic remote question', options: [] }] }] }
  f.watcher.useRemoteHosts({ hosts: () => [{ hostId: remoteId, reads: false, control: false, connected: true, permissionCeiling: 'approval-required' as const }], snapshot: () => remoteSnapshot,
    read: async () => null, control: async () => null, subscribe: () => () => undefined })
  await f.control.watcherRecords.update(record => { record.requests.at(-1)!.participants.push({ target: remoteTarget, requestId: record.requests.at(-1)!.id,
    startedBy: 'user', generation: 0, state: 'participating', promptCount: 0 }) })
  expect(f.phone.state(true).needsYou).toMatchObject([{ target: remoteTarget, provider: 'claude', mayAnswer: false }])
  const shell = await peer.call('local-list', { op: 'shell' })
  expect((shell.result as { host: { threads: { id: string }[] } }).host.threads.some(row => row.id === remoteTarget.threadId)).toBe(false)
})

it('shows Watcher’s own question as a card on the phone and takes its answer as the user’s, under the answers grant', async () => {
  // #2228: the card the phone already draws for Watcher's thread, with no request of a provider's behind it.
  const f = await fixture(), peer = await f.pair()
  const asked = await f.watcher.ask(f.target.threadId, { question: 'Run Owl build’s CI again?', options: [{ label: 'Run it again' }, { label: 'Leave it failed' }] }) as { questionId: string }
  const requestId = watcherQuestionRequestId(asked.questionId)
  expect(f.phone.state(false).needsYou).toEqual([expect.objectContaining({ target: f.target, mayAnswer: false,
    request: expect.objectContaining({ id: requestId, kind: 'question', questions: [expect.objectContaining({ options: [expect.objectContaining({ label: 'Run it again' }), expect.objectContaining({ label: 'Leave it failed' })] })] }) })])
  const answer = { op: 'watcher-phone-answer', request: { target: f.target, command: { type: 'answer', threadId: f.target.threadId, requestId,
    answer: 'Run it again', questionAnswers: { [WATCHER_QUESTION_FIELD]: { optionIds: ['choice-1'] } } } } }
  expect(await peer.call('not-granted', answer)).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  expect(f.watcher.state().questions![0]).toMatchObject({ state: 'open' })
  f.canAnswer(true)
  expect(await peer.call('granted', answer)).toMatchObject({ ok: true, result: { status: 'ok' } })
  expect(f.watcher.state().questions![0]).toMatchObject({ state: 'answered', choice: 'Run it again' })
  expect(f.workspace.adapters.codex.commands.filter(row => row.type === 'answer')).toHaveLength(0)
  expect(f.phone.state(true).needsYou).toEqual([])
  expect(await peer.call('again', answer)).toMatchObject({ ok: false, error: { code: 'stale_request' } })
})

it('offers Skip on Watcher’s own question on the phone and takes the phone’s skip as the user’s, with no choice (#2477)', async () => {
  const f = await fixture(), peer = await f.pair()
  const asked = await f.watcher.ask(f.target.threadId, { question: 'Run Owl build’s CI again?', options: [{ label: 'Run it again' }, { label: 'Leave it failed' }] }) as { questionId: string }
  const requestId = watcherQuestionRequestId(asked.questionId)
  expect(f.phone.state(true).needsYou).toEqual([expect.objectContaining({ request: expect.objectContaining({ id: requestId, skippable: true }) })])
  f.canAnswer(true)
  // What the iPhone sends for Skip on a skippable card: the card's own skip (SottoCore's Commands.swift).
  const skip = { op: 'watcher-phone-answer', request: { target: f.target, command: { type: 'answer', threadId: f.target.threadId, requestId, answer: '', skipped: true } } }
  expect(await peer.call('skip', skip)).toMatchObject({ ok: true, result: { status: 'ok' } })
  expect(f.watcher.state().questions![0]).toMatchObject({ state: 'skipped' })
  expect(f.watcher.state().questions![0]!.choice).toBeUndefined()
  expect(f.workspace.adapters.codex.commands.filter(row => row.type === 'answer')).toHaveLength(0)
  expect(f.phone.state(true).needsYou).toEqual([])
})

it('projects worker cards inside Watcher and routes the user answer to the worker under a freshly checked answers grant without takeover', async () => {
  const f = await fixture(), peer = await f.pair()
  await peer.call('send', f.send(peer.paired.clientId)); const worker = await f.start()
  f.native(worker.threadId).requests = [{ id: 'native-permission', kind: 'permission', text: 'Synthetic worker permission', options: [] }]
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(f.phone.state(false).needsYou).toMatchObject([{ target: worker, provider: 'codex', mayAnswer: false }])
  const answer = { op: 'watcher-phone-answer', request: { target: worker, command: { type: 'answer', threadId: worker.threadId,
    requestId: 'native-permission', answer: 'Allow', approved: true } } }
  expect(await peer.call('denied', answer)).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  expect(f.native(worker.threadId).requests).toHaveLength(1)
  f.canAnswer(true)
  expect(await peer.call('allowed', answer)).toMatchObject({ ok: true, result: { status: 'ok' } })
  expect(f.workspace.adapters.codex.commands.findLast(row => row.type === 'answer')).toMatchObject({ threadId: f.native(worker.threadId).id, requestId: 'native-permission', approved: true })
  expect(f.watcher.state().requests.at(-1)?.participants[0]?.state).toBe('participating')
  expect(await peer.call('stale', answer)).toMatchObject({ ok: false, error: { code: 'stale_request' } })
})

it.each([
  { kind: 'permission' as const, answer: 'Deny', approved: false },
  { kind: 'question' as const, answer: 'Synthetic explicit phone answer' },
])('delivers an explicit phone $kind answer after desktop recovery without releasing the set-aside prompt', async choice => {
  const f = await fixture(), peer = await f.pair()
  await peer.call('send', f.send(peer.paired.clientId)); const worker = await f.start()
  await f.finish(worker.threadId)
  const original = { type: 'manual-send' as const, threadId: worker.threadId, draftId: randomUUID(), text: 'Synthetic unconfirmed phone-worker prompt' }
  const adapter = f.workspace.adapters.codex, execute = adapter.execute.bind(adapter)
  const spy = vi.spyOn(adapter, 'execute').mockImplementation(async command => {
    if (command.type === 'send' && command.text === original.text) {
      adapter.commands.push(structuredClone(command))
      return { accepted: false, uncertain: true, error: 'Synthetic lost send acknowledgement' }
    }
    return execute(command)
  })
  try { await f.control.commandShell(original) } finally { spy.mockRestore() }
  const oldDelivery = () => f.control.shell().deliveries?.find(item => item.threadId === worker.threadId && item.draftId === original.draftId)
  expect(oldDelivery()).toMatchObject({ status: 'uncertain' })
  expect((await f.control.commandShell({ type: 'set-aside-send', threadId: worker.threadId, draftId: original.draftId })).error).toBeNull()
  const requestId = randomUUID(), otherId = randomUUID()
  f.native(worker.threadId).requests = [
    { id: requestId, kind: choice.kind, text: 'Synthetic pending worker card', options: [] },
    { id: otherId, kind: 'question', text: 'Synthetic other worker card', options: [] },
  ]
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  const answer = { op: 'watcher-phone-answer', request: { target: worker, command: { type: 'answer', threadId: worker.threadId,
    requestId, answer: choice.answer, ...('approved' in choice ? { approved: choice.approved } : {}) } } }
  const answers = () => adapter.commands.filter(command => command.type === 'answer')
  expect(f.phone.state(false).needsYou).toEqual(expect.arrayContaining([expect.objectContaining({ target: worker, request: expect.objectContaining({ id: requestId }), mayAnswer: false })]))
  expect(await peer.call('not-granted', answer)).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  expect(answers()).toHaveLength(0)
  f.canAnswer(true)
  expect(f.phone.state(true).needsYou).toEqual(expect.arrayContaining([expect.objectContaining({ target: worker, request: expect.objectContaining({ id: requestId }), mayAnswer: true })]))
  expect(await peer.call('explicit-answer', answer)).toMatchObject({ ok: true, result: { status: 'ok' } })
  expect(answers()).toEqual([expect.objectContaining({ threadId: f.native(worker.threadId).id, requestId, answer: choice.answer,
    ...('approved' in choice ? { approved: choice.approved } : {}) })])
  expect(f.native(worker.threadId).requests.map(request => request.id)).toEqual([otherId])
  f.canAnswer(false)
  expect(await peer.call('revoked', { ...answer, request: { ...answer.request, command: { ...answer.request.command, requestId: otherId, answer: 'Synthetic later answer' } } }))
    .toMatchObject({ ok: false, error: { code: 'forbidden' } })
  expect(answers()).toHaveLength(1)
  expect(f.native(worker.threadId).requests.map(request => request.id)).toEqual([otherId])
  expect(oldDelivery()).toMatchObject({ status: 'uncertain', setAside: true })
  expect(oldDelivery()?.updatesResumed).not.toBe(true)
  const watch = f.watcher.state().standingWatches!.find(row => row.target.threadId === worker.threadId)!
  expect(await f.watcher.invoke(f.target.threadId, 'send_to_thread', { requestId: watch.id, retryKey: randomUUID(), target: worker,
    text: 'Synthetic forbidden automatic continuation', delivery: 'now' })).toMatchObject({ status: 'refused' })
  await f.control.commandShell(original)
  expect(adapter.commands.filter(command => command.type === 'send' && command.text === original.text)).toHaveLength(1)
})

it('holds Watcher behind a phone direct send and binds Stop all previews to the exact user and ownership', async () => {
  const f = await fixture(), peer = await f.pair(), other = await f.pair()
  await peer.call('send', f.send(peer.paired.clientId)); const worker = await f.start()
  const preview = await peer.call('preview', { op: 'watcher-phone-prepare-stop-all' })
  const confirmationId = (preview.result as { confirmationId: string }).confirmationId
  expect(preview).toMatchObject({ ok: true, result: { targets: [{ ...worker, title: 'Synthetic worker', provider: 'codex' }] } })
  expect(await other.call('stolen', { op: 'watcher-phone-stop-all', confirmationId })).toMatchObject({ ok: true, result: { status: 'refused', code: 'TARGET_CHANGED' } })
  await f.finish(worker.threadId)
  expect(await peer.call('direct', { op: 'command', command: { type: 'manual-send', threadId: worker.threadId, draftId: randomUUID(), text: 'Synthetic direct user input' } })).toMatchObject({ ok: true })
  // The thread stays watched; while the user's own turn runs, Watcher may only steer it, and Stop all leaves it be.
  expect(f.watcher.state().requests.at(-1)?.participants[0]?.state).toBe('participating')
  const watch = f.watcher.state().standingWatches!.find(row => row.target.threadId === worker.threadId)!
  expect(f.phone.state(false).watchedThreads.find(row => row.target.threadId === worker.threadId)).toMatchObject({ watched: true, paused: true })
  for (const delivery of ['now', 'queue']) {
    expect(await f.watcher.invoke(f.target.threadId, 'send_to_thread', { requestId: watch.id, retryKey: randomUUID(),
      target: worker, delivery, text: 'Synthetic automatic follow-up' })).toMatchObject({ status: 'refused', code: 'THREAD_BUSY' })
  }
  expect(await peer.call('changed', { op: 'watcher-phone-stop-all', confirmationId })).toMatchObject({ ok: true, result: { status: 'refused', code: 'TARGET_CHANGED' } })
  await f.finish(f.target.threadId); await peer.call('second-send', f.send(peer.paired.clientId)); const eligible = await f.start()
  const latest = await peer.call('latest', { op: 'watcher-phone-prepare-stop-all' })
  const id = (latest.result as { confirmationId: string }).confirmationId
  expect(await peer.call('stop', { op: 'watcher-phone-stop-all', confirmationId: id })).toMatchObject({ ok: true, result: { status: 'ok', results: [{ target: eligible, status: 'stopped' }] } })
  expect(await peer.call('consumed', { op: 'watcher-phone-stop-all', confirmationId: id })).toMatchObject({ ok: true, result: { status: 'refused' } })
})

it('rechecks the phone policy at the worker writer after an allowed card waits in the lane', async () => {
  const f = await fixture(), peer = await f.pair(); await peer.call('send', f.send(peer.paired.clientId)); const worker = await f.start()
  f.native(worker.threadId).requests = [{ id: 'permission', kind: 'permission', text: 'Synthetic request', options: [] }]
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' }); f.canAnswer(true)
  const barrier = deferred<void>(), original = f.workspace.host.execute.bind(f.workspace.host)
  const entered = deferred<void>()
  vi.spyOn(f.workspace.host, 'execute').mockImplementation(async (command, ...rest) => {
    if (command.type === 'answer') { entered.resolve(); await barrier.promise }
    return original(command, ...rest)
  })
  const pending = peer.call('answer', { op: 'watcher-phone-answer', request: { target: worker,
    command: { type: 'answer', threadId: worker.threadId, requestId: 'permission', answer: 'Allow', approved: true } } })
  await entered.promise; f.canAnswer(false); barrier.resolve()
  expect(await pending).toMatchObject({ ok: false })
  expect(f.workspace.adapters.codex.commands.filter(row => row.type === 'answer')).toHaveLength(0)
})


it('fences phone instructions at admission and dispatch while Watcher changes provider', async () => {
  const f = await fixture(), peer = await f.pair()
  await f.control.commandShell({ type: 'connect', provider: 'claude' })
  const model = f.control.shell().host.models.find(row => row.providerId === 'claude')!
  const entered = deferred<void>(), release = deferred<void>()
  const original = f.control.commandForWatcherRoom.bind(f.control)
  vi.spyOn(f.control, 'commandForWatcherRoom').mockImplementation(async command => {
    if (command.type === 'create-project' && command.provider === 'claude') { entered.resolve(); await release.promise }
    return original(command)
  })
  const changing = f.watcher.open({ provider: 'claude', modelId: model.id })
  try {
    await entered.promise
    const admitted = vi.spyOn(f.control, 'commandFromWatcherPhone')
    expect(await peer.call('during-change', f.send(peer.paired.clientId))).toMatchObject({ ok: true, result: { status: 'refused' } })
    expect(admitted).not.toHaveBeenCalled()
    // Exercise dispatch independently: even a command already tagged with a phone origin must refuse.
    const packet = f.send(peer.paired.clientId)
    const late = await f.control.commandFromWatcherPhone({ type: 'send', draft: {
      threadId: f.target.threadId, draftId: packet.request.draftId, text: packet.request.text, attachments: [],
      binding: { requestId: null, questionsDigest: null } } }, { phoneOrigin: { ...packet.request.origin, kind: 'phone' }, guard: () => undefined },
    { clientId: peer.paired.clientId, transport: 'socket', user: 'synthetic-user', selectedThreadId: f.target.threadId })
    expect(late.error).toContain('provider change')
    expect(f.workspace.adapters.codex.commands.filter(command => command.type === 'send')).toHaveLength(0)
  } finally { release.resolve(); await changing }
})


it('reconciles a lost Stop all reply from a client-bound receipt with partial results and no repeated stop', async () => {
  const f = await fixture(), peer = await f.pair(), other = await f.pair()
  await peer.call('send', f.send(peer.paired.clientId)); const first = await f.start(), second = await f.start()
  const preview = await peer.call('preview', { op: 'watcher-phone-prepare-stop-all' })
  const packet = { op: 'watcher-phone-stop-all', confirmationId: (preview.result as { confirmationId: string }).confirmationId }
  const entered = deferred<void>(), release = deferred<void>(), original = f.workspace.host.execute.bind(f.workspace.host)
  vi.spyOn(f.workspace.host, 'execute').mockImplementation(async (command, ...rest) => {
    if (command.type === 'interrupt' && command.threadId === first.threadId) { entered.resolve(); await release.promise }
    if (command.type === 'interrupt' && command.threadId === second.threadId) throw new Error('Synthetic stop unavailable')
    return original(command, ...rest)
  })
  const resumed = await rawPeer(f.server.descriptor.port, f.pairing.signSession(peer.paired.clientId, Date.now()))
  cleanups.push(async () => resumed.frames.close())
  await resumed.call('hello', { op: 'hello', accepts: ['watcher-phone', 'watcher-phone-stop-all'] })
  const pending = peer.call('lost-stop', packet)
  try {
    await entered.promise
    expect(await resumed.call('pending-receipt', { op: 'receipt', commandId: 'lost-stop' })).toMatchObject({ ok: true, result: { status: 'pending' } })
    expect(await other.call('private-receipt', { op: 'receipt', commandId: 'lost-stop' })).toMatchObject({ ok: true, result: { status: 'unknown' } })
  } finally { release.resolve() }
  const completed = await pending
  expect(completed).toMatchObject({ ok: true, result: { status: 'ok', results: expect.arrayContaining([
    expect.objectContaining({ target: first, status: 'stopped' }), expect.objectContaining({ target: second, status: 'uncertain' })]) } })
  // Discard the acknowledgement and close its connection; recover through the same pairing.
  peer.messages.splice(peer.messages.findIndex(message => message.id === 'lost-stop'), 1); peer.frames.close()
  const result = completed.result as { results: unknown[] }
  const recovered = await resumed.call('completed-receipt', { op: 'receipt', commandId: 'lost-stop' })
  expect(hostReceiptSchema.parse(recovered.result)).toMatchObject({ status: 'completed', watcherStop: { status: 'ok', results: result.results } })
  const before = f.workspace.adapters.codex.commands.filter(command => command.type === 'interrupt').length
  expect(await resumed.call('lost-stop', packet)).toMatchObject({ ok: true, result: { status: 'ok', results: result.results } })
  expect(f.workspace.adapters.codex.commands.filter(command => command.type === 'interrupt')).toHaveLength(before)
  resumed.messages.splice(resumed.messages.findIndex(message => message.id === 'lost-stop'), 1)
  expect(await resumed.call('lost-stop', { ...packet, confirmationId: randomUUID() })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
})


it('keeps standing watches through stopped and closed requests until explicit unwatch', async () => {
  const f = await fixture(), peer = await f.pair(['watcher-phone', 'watcher-phone-stop-all', 'watcher-phone-manage'])
  await peer.call('send', f.send(peer.paired.clientId)); const worker = await f.start()
  const watched = () => f.phone.state(false).watchedThreads.find(row => row.target.threadId === worker.threadId)!.watched
  expect(watched()).toBe(true)
  const preview = await peer.call('preview', { op: 'watcher-phone-prepare-stop-all' })
  await peer.call('stop', { op: 'watcher-phone-stop-all', confirmationId: (preview.result as { confirmationId: string }).confirmationId })
  expect(f.watcher.state().requests.at(-1)?.state).toBe('stopped')
  expect(watched()).toBe(true)
  const shell = await peer.call('after-stop', { op: 'shell' })
  expect((shell.result as { host: { threads: { id: string; watchedByWatcher?: boolean }[] } }).host.threads.find(row => row.id === worker.threadId)?.watchedByWatcher).toBe(true)
  await f.control.watcherRecords.update(record => { const request = record.requests.at(-1)!; request.state = 'closed'; request.closedAt = new Date().toISOString() })
  expect(watched()).toBe(true)
  expect(await f.watcher.unwatchThread({ target: worker })).toMatchObject({ status: 'ok' })
  expect(watched()).toBe(false)
})

it('shows a phone from before standing watches only the threads a request watches, as it always counted them', async () => {
  const f = await fixture(), old = await f.pair(), current = await f.pair(['watcher-phone', 'watcher-phone-stop-all', 'watcher-phone-manage'])
  await old.call('send', f.send(old.paired.clientId))
  // Watcher started one thread for the request, which keeps its standing watch; another only takes part in the request.
  const standing = await f.start(), requestOnly = await f.start()
  await f.control.watcherRecords.update(record => { record.watches = (record.watches ?? []).filter(watch => watch.target.threadId !== requestOnly.threadId) })
  type Page = { standingWatches?: unknown; watchedThreads: { target: { threadId: string }; watched: boolean; paused?: boolean }[] }
  const page = async (peer: typeof old, id: string) => ((await peer.call(id, { op: 'watcher-phone-read' })).result as { state: Page }).state
  const shell = async (peer: typeof old, id: string) => ((await peer.call(id, { op: 'shell' })).result as { watcher: Page; host: { threads: { id: string; watchedByWatcher?: boolean }[] } })
  const oldPage = await page(old, 'old-read'), oldShell = await shell(old, 'old-shell')
  for (const seen of [oldPage, oldShell.watcher]) {
    expect(seen.standingWatches).toBeUndefined()
    expect(seen.watchedThreads.map(row => [row.target.threadId, row.watched, row.paused])).toEqual([[requestOnly.threadId, true, undefined]])
  }
  expect(oldShell.host.threads.find(row => row.id === standing.threadId)?.watchedByWatcher).toBe(false)
  expect(oldShell.host.threads.find(row => row.id === requestOnly.threadId)?.watchedByWatcher).toBe(true)
  // A phone that negotiated management sees both, and the standing watch.
  const currentPage = await page(current, 'current-read')
  expect(currentPage.standingWatches).toEqual([expect.objectContaining({ target: standing })])
  expect(currentPage.watchedThreads.map(row => [row.target.threadId, row.watched]).sort()).toEqual([[requestOnly.threadId, true], [standing.threadId, true]].sort())
  expect((await shell(current, 'current-shell')).host.threads.find(row => row.id === standing.threadId)?.watchedByWatcher).toBe(true)
})

it('marks a thread taking part in an active request watched in the room, the phone page and the phone shell alike', async () => {
  const f = await fixture(), peer = await f.pair()
  await peer.call('send', f.send(peer.paired.clientId)); const worker = await f.start()
  // As on a paired host without standing watches: the thread takes part in the request and has no watch of its own.
  await f.control.watcherRecords.update(record => { record.watches = (record.watches ?? []).filter(watch => watch.target.threadId !== worker.threadId) })
  expect(f.watcher.state().standingWatches?.some(watch => watch.target.threadId === worker.threadId)).toBe(false)
  const room = () => f.watcher.state().watchedThreads.find(row => row.target.threadId === worker.threadId)
  const page = () => f.phone.state(false).watchedThreads.find(row => row.target.threadId === worker.threadId)
  const shell = async (id: string) => ((await peer.call(id, { op: 'shell' })).result as { host: { threads: { id: string; watchedByWatcher?: boolean }[] } })
    .host.threads.find(row => row.id === worker.threadId)?.watchedByWatcher
  expect(room()).toMatchObject({ watched: true, paused: false })
  expect(page()).toMatchObject({ watched: true, takenOver: false })
  expect(await shell('request-only')).toBe(true)
  f.native(worker.threadId).requests = [{ id: 'request-only-card', kind: 'question', text: 'Synthetic question', options: [] }]
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(f.phone.state(false).needsYou.some(row => row.target.threadId === worker.threadId)).toBe(true)
  f.native(worker.threadId).requests = []
  // The user's own send takes over a thread watched only through a request: it leaves Watched on every surface.
  await f.finish(worker.threadId)
  expect(await peer.call('direct', { op: 'command', command: { type: 'manual-send', threadId: worker.threadId, draftId: randomUUID(), text: 'Synthetic direct user input' } })).toMatchObject({ ok: true })
  expect(room()?.watched).toBe(false)
  expect(page()).toMatchObject({ watched: false, takenOver: true })
  expect(await shell('taken-over')).toBe(false)
})

it('keeps a phone Stop all preview valid when another phone opens many previews', async () => {
  const f = await fixture(), first = await f.pair(), other = await f.pair()
  await first.call('send', f.send(first.paired.clientId)); const worker = await f.start()
  const preview = await first.call('preview', { op: 'watcher-phone-prepare-stop-all' })
  expect(preview).toMatchObject({ ok: true, result: { status: 'ok' } })
  const otherOldest = await other.call('other-oldest', { op: 'watcher-phone-prepare-stop-all' })
  for (let index = 0; index < WATCHER_STOP_ALL_PREVIEW_LIMIT * 5; index++) {
    expect(await other.call(`preview-${index}`, { op: 'watcher-phone-prepare-stop-all' })).toMatchObject({ ok: true, result: { status: 'ok' } })
  }
  const retained = (f.watcher as unknown as { confirmations: ReadonlyMap<string, unknown> }).confirmations
  expect(retained.size).toBe(WATCHER_STOP_ALL_PREVIEW_LIMIT + 1)
  expect(await other.call('replaced', { op: 'watcher-phone-stop-all', confirmationId: (otherOldest.result as { confirmationId: string }).confirmationId }))
    .toMatchObject({ ok: true, result: { status: 'refused', code: 'TARGET_CHANGED', message: expect.stringContaining('replaced by a newer one') } })
  const confirmationId = (preview.result as { confirmationId: string }).confirmationId
  expect(await other.call('stolen', { op: 'watcher-phone-stop-all', confirmationId })).toMatchObject({ ok: true, result: { status: 'refused', code: 'TARGET_CHANGED' } })
  expect(await f.watcher.stopAll(confirmationId)).toMatchObject({ status: 'refused', code: 'TARGET_CHANGED' })
  expect(await first.call('stop', { op: 'watcher-phone-stop-all', confirmationId: (preview.result as { confirmationId: string }).confirmationId }))
    .toMatchObject({ ok: true, result: { status: 'ok', results: [{ target: worker, status: 'stopped' }] } })
  // Expiration releases each client's retained previews.
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001)
  try {
    expect(f.watcher.prepareStopAll()).toMatchObject({ status: 'ok' })
    expect(await other.call('after-expiry', { op: 'watcher-phone-prepare-stop-all' })).toMatchObject({ ok: true, result: { status: 'ok' } })
    expect(retained.size).toBe(2)
  } finally { clock.mockRestore() }
})

it.each(['existing', 'newest'])('keeps the desktop room\'s %s Stop all preview usable when a phone opens many previews', async choice => {
  const f = await fixture(), peer = await f.pair()
  await peer.call('send', f.send(peer.paired.clientId)); const worker = await f.start()
  const existing = f.watcher.prepareStopAll()
  if (existing.status !== 'ok') throw new Error('desktop preview refused')
  let phonePreview
  // Cross the former shared cap as well as the per-client cap.
  for (let index = 0; index < 80; index++) phonePreview = await peer.call(`preview-${index}`, { op: 'watcher-phone-prepare-stop-all' })
  const newest = f.watcher.prepareStopAll()
  expect(newest).toMatchObject({ status: 'ok' })
  if (newest.status !== 'ok') throw new Error('new desktop preview refused')
  expect(phonePreview).toMatchObject({ ok: true, result: { status: 'ok' } })
  const phoneConfirmationId = (phonePreview!.result as { confirmationId: string }).confirmationId
  expect(await f.watcher.stopAll(phoneConfirmationId)).toMatchObject({ status: 'refused', code: 'TARGET_CHANGED' })
  expect(await peer.call('desktop-preview', { op: 'watcher-phone-stop-all', confirmationId: existing.confirmationId }))
    .toMatchObject({ ok: true, result: { status: 'refused', code: 'TARGET_CHANGED' } })
  const retained = (f.watcher as unknown as { confirmations: ReadonlyMap<string, unknown> }).confirmations
  expect(retained.size).toBe(WATCHER_STOP_ALL_PREVIEW_LIMIT + 2)
  expect(retained.has(phoneConfirmationId)).toBe(true)
  expect(await f.watcher.stopAll(choice === 'existing' ? existing.confirmationId : newest.confirmationId))
    .toMatchObject({ status: 'ok', results: [{ target: worker, status: 'stopped' }] })
  expect(f.workspace.adapters.codex.commands.filter(row => row.type === 'interrupt')).toHaveLength(1)
})

it('replays a phone worker answer after reconnect without answering again or requiring a new grant', async () => {
  const f = await fixture(), peer = await f.pair()
  await peer.call('send', f.send(peer.paired.clientId)); const worker = await f.start()
  f.native(worker.threadId).requests = [{ id: 'permission', kind: 'permission', text: 'Synthetic worker permission', options: [] }]
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' }); f.canAnswer(true)
  const answer = { op: 'watcher-phone-answer', request: { target: worker, command: { type: 'answer', threadId: worker.threadId,
    requestId: 'permission', answer: 'Allow', approved: true } } }
  expect(await peer.call('ans-1', answer)).toMatchObject({ ok: true, result: { status: 'ok' } })
  expect(f.phone.state(true).needsYou.some(card => card.request.id === 'permission')).toBe(false)
  peer.messages.splice(peer.messages.findIndex(message => message.id === 'ans-1'), 1); peer.frames.close()
  const resumed = await rawPeer(f.server.descriptor.port, f.pairing.signSession(peer.paired.clientId, Date.now()))
  cleanups.push(async () => resumed.frames.close())
  await resumed.call('hello', { op: 'hello', accepts: ['watcher-phone'] })
  expect(await resumed.call('receipt', { op: 'receipt', commandId: 'ans-1' })).toMatchObject({ ok: true, result: { status: 'completed', answerDelivered: true } })
  expect(await resumed.call('ans-1', answer)).toMatchObject({ ok: true, result: { status: 'ok' } })
  resumed.messages.splice(resumed.messages.findIndex(message => message.id === 'ans-1'), 1); f.canAnswer(false)
  // An unrelated error in the fresh shell cannot change the original answer's successful outcome.
  await f.control.commandShell({ type: 'manual-send', threadId: 'missing-thread', text: 'Synthetic unknown thread' })
  expect(f.control.shell().error).toBeTruthy()
  expect(await resumed.call('ans-1', answer)).toMatchObject({ ok: true, result: { status: 'ok' } })
  for (const changed of [
    { ...answer, request: { ...answer.request, command: { ...answer.request.command, approved: false } } },
    { ...answer, request: { ...answer.request, target: { ...worker, hostId: randomUUID() } } },
  ]) {
    resumed.messages.splice(resumed.messages.findIndex(message => message.id === 'ans-1'), 1)
    expect(await resumed.call('ans-1', changed)).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  }
  const other = await f.pair()
  expect(await other.call('receipt', { op: 'receipt', commandId: 'ans-1' })).toMatchObject({ ok: true, result: { status: 'unknown' } })
  expect(await other.call('ans-1', answer)).toMatchObject({ ok: false, error: { code: 'stale_request' } })
  f.native(worker.threadId).requests = [{ id: 'new-permission', kind: 'permission', text: 'Synthetic later permission', options: [] }]
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(await resumed.call('ans-new', { ...answer, request: { ...answer.request, command: { ...answer.request.command, requestId: 'new-permission' } } }))
    .toMatchObject({ ok: false, error: { code: 'forbidden' } })
  expect(f.native(worker.threadId).requests).toHaveLength(1)
  expect(f.workspace.adapters.codex.commands.filter(command => command.type === 'answer')).toHaveLength(1)
})


it('negotiates Watcher management separately and replays outcomes without undoing newer choices', async () => {
  const f = await fixture(), old = await f.pair(), peer = await f.pair(['watcher-phone', 'watcher-phone-manage'])
  expect(peer.hello).toMatchObject({ ok: true, result: { features: expect.arrayContaining(['watcher-phone-manage']) } })
  f.workspace.adapters.codex.state.models[0]!.runtimeModes = ['approval-required', 'auto-accept-edits', 'auto', 'full-access']
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  const change = { op: 'watcher-phone-set-permission', request: { runtimeMode: 'auto-accept-edits' } }
  expect(await old.call('old-mode', change)).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  expect(await peer.call('mode-denied', change)).toMatchObject({ ok: true, result: { status: 'refused', code: 'PERMISSION_TOO_WIDE' } })
  expect(f.watcher.state().runtimeMode).toBe('approval-required')
  f.canAnswer(true)
  expect(await peer.call('mode', change)).toMatchObject({ ok: true, result: { status: 'ok', state: { runtimeMode: 'auto-accept-edits', current: { runtimeMode: 'auto-accept-edits' } } } })
  f.canAnswer(false)
  expect(await peer.call('narrow', { op: 'watcher-phone-set-permission', request: { runtimeMode: 'approval-required' } })).toMatchObject({ ok: true, result: { status: 'ok' } })
  peer.messages.splice(peer.messages.findIndex(message => message.id === 'mode'), 1)
  expect(await peer.call('mode', change)).toMatchObject({ ok: true, result: { status: 'ok', state: { runtimeMode: 'approval-required' } } })
  peer.messages.splice(peer.messages.findIndex(message => message.id === 'mode'), 1)
  expect(await peer.call('mode', { ...change, request: { runtimeMode: 'auto' } })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  expect(hostReceiptSchema.parse((await peer.call('mode-receipt', { op: 'receipt', commandId: 'mode' })).result)).toMatchObject({ status: 'completed', watcherManage: { status: 'ok' } })
  expect(await peer.call('full-denied', { ...change, request: { runtimeMode: 'full-access' } })).toMatchObject({ ok: true, result: { status: 'refused', code: 'PERMISSION_TOO_WIDE' } })
  expect(await peer.call('grant', { op: 'watcher-phone-set-permission', request: { runtimeMode: 'always' } })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  await peer.call('send', f.send(peer.paired.clientId)); const worker = await f.start()
  const watch = { op: 'watcher-phone-watch', request: { target: worker } }
  expect(await old.call('old-watch', watch)).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  expect(await peer.call('watch', watch)).toMatchObject({ ok: true, result: { status: 'ok', state: { standingWatches: expect.arrayContaining([expect.objectContaining({ target: worker })]) } } })
  expect(f.phone.state(false).watchedThreads.find(row => row.target.threadId === worker.threadId)?.watched).toBe(true)
  f.native(worker.threadId).requests = [{ id: 'unwatched-card', kind: 'question', text: 'Synthetic question', options: [] }]
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(f.phone.state(false).needsYou.some(row => row.target.threadId === worker.threadId)).toBe(true)
  expect(await peer.call('unwatch', { op: 'watcher-phone-unwatch', request: { target: worker } })).toMatchObject({ ok: true, result: { status: 'ok' } })
  expect(f.phone.state(false).watchedThreads.find(row => row.target.threadId === worker.threadId)?.watched).toBe(false)
  expect(f.phone.state(false).needsYou.some(row => row.target.threadId === worker.threadId)).toBe(false)
  peer.messages.splice(peer.messages.findIndex(message => message.id === 'watch'), 1)
  await peer.call('watch', watch)
  expect(f.phone.state(false).standingWatches?.some(row => row.target.threadId === worker.threadId)).toBe(false)
  const shell = await peer.call('watch-shell', { op: 'shell' })
  expect((shell.result as { host: { threads: { id: string; watchedByWatcher?: boolean }[] } }).host.threads.find(row => row.id === worker.threadId)?.watchedByWatcher).toBe(false)
})

it('keeps own-change metadata attached to the Watcher reply in the phone projection', async () => {
  const f = await fixture(), peer = await f.pair()
  await peer.call('send', f.send(peer.paired.clientId)); await f.finish(f.target.threadId)
  const ownChange = { replyMessageId: 'changed-reply', turnId: 'changed-turn', files: ['src/example.ts'], fileCount: 1, reason: null, source: 'provider-file-change' as const }
  f.native(f.target.threadId).messages.push({ id: ownChange.replyMessageId, role: 'assistant', text: 'Changed a file.', createdAt: new Date().toISOString(), watcherOwnChange: ownChange })
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(f.phone.state(false).ownChanges).toContainEqual(ownChange)
})

it('shows a Watcher reply without the reason line its own-change line shows, on the desktop and the phone alike', async () => {
  const f = await fixture(), peer = await f.pair()
  await peer.call('send', f.send(peer.paired.clientId)); await f.finish(f.target.threadId)
  const reason = 'A one-word typo is smaller than briefing a thread.'
  const ownChange = { replyMessageId: 'reasoned-reply', turnId: 'reasoned-turn', files: ['src/example.ts'], fileCount: 1, reason, source: 'provider-file-change' as const }
  f.native(f.target.threadId).messages.push({ id: ownChange.replyMessageId, role: 'assistant', text: `I fixed the typo myself.\n\nWatcher change reason: ${reason}`,
    createdAt: new Date().toISOString(), watcherOwnChange: ownChange })
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  // The room's pane and Copy read the coordinator's detail; the phone reads its projection of it.
  expect(f.control.threadDetail(f.target.threadId)?.messages.find(message => message.id === ownChange.replyMessageId)?.text).toBe('I fixed the typo myself.')
  const phone = f.phone.state(false)
  expect(phone.conversation.messages.find(message => message.id === ownChange.replyMessageId)?.text).toBe('I fixed the typo myself.')
  expect(phone.ownChanges).toContainEqual(ownChange)
  expect(f.watcher.state().ownChanges).toContainEqual(ownChange)
  // The provider's own history keeps what Watcher wrote.
  expect(f.native(f.target.threadId).messages.at(-1)?.text).toContain('Watcher change reason: ')
})

it('rechecks phone permission authority after an await before the native writer', async () => {
  const f = await fixture(), peer = await f.pair(['watcher-phone', 'watcher-phone-manage'])
  f.workspace.adapters.codex.state.models[0]!.runtimeModes = ['approval-required', 'auto-accept-edits', 'auto', 'full-access']
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  f.canAnswer(true)
  const entered = deferred<void>(), proceed = deferred<void>()
  const original = f.control.commandForWatcherRoom.bind(f.control)
  const spy = vi.spyOn(f.control, 'commandForWatcherRoom').mockImplementation(async (command, guard) => {
    entered.resolve(); await proceed.promise; guard?.(); return original(command, guard)
  })
  const before = f.workspace.adapters.codex.commands.length
  const pending = peer.call('revoked-mode', { op: 'watcher-phone-set-permission', request: { runtimeMode: 'full-access' } })
  await entered.promise; f.canAnswer(false); proceed.resolve()
  expect(await pending).toMatchObject({ ok: false, error: { code: 'unavailable' } })
  expect(f.watcher.state().runtimeMode).toBe('approval-required')
  expect(f.workspace.adapters.codex.commands).toHaveLength(before)
  spy.mockRestore()
})

// Steering Watcher from the phone (#1229, Zach's pick B): Send steers into Watcher's running turn, or the message goes next.
const STEER = ['watcher-phone', 'watcher-phone-stop-all', 'watcher-phone-manage', 'watcher-phone-steer']
type Fixture = Awaited<ReturnType<typeof fixture>>
/** Ends a thread's turn, as its provider reports a finished one. */
async function settle(f: Fixture, threadId: string) {
  const thread = f.native(threadId); thread.status = 'idle'; thread.lastTurn = { id: thread.lastTurn?.id ?? randomUUID(), status: 'completed' }
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
}
/**
 * Watcher's provider takes a steer as its running turn's newest user message, as a real one does; this fake's own steer
 * ends the turn instead. `refuse` makes the next steer find the turn already over, so the provider takes nothing.
 */
function takeSteers(f: Fixture) {
  const codex = f.workspace.adapters.codex, execute = codex.execute.bind(codex)
  const options = { refuse: false }
  vi.spyOn(codex, 'execute').mockImplementation(async command => {
    if (command.type !== 'steer') return execute(command)
    codex.commands.push(structuredClone(command))
    const master = codex.state.threads.find(thread => thread.id === command.threadId)!
    if (options.refuse) {
      options.refuse = false
      master.status = 'idle'; master.lastTurn = { id: master.lastTurn?.id ?? randomUUID(), status: 'completed' }
      codex.emit()
      return { accepted: false, error: 'There is no running turn to steer.' }
    }
    master.messages.push({ id: command.messageId, commandId: command.commandId, role: 'user', text: command.text, createdAt: new Date().toISOString() })
    master.lastUserMessageId = command.messageId
    codex.emit()
    return { accepted: true }
  })
  return options
}
/** Sotto's news of a watched thread's question, sent to Watcher; Watcher's turn on it then runs. */
async function startNews(f: Fixture) {
  const model = f.control.shell().host.models.find(row => row.providerId === 'codex')!
  const project = f.control.shell().host.projects.find(row => row.providerId === 'codex')!
  const watched = { hostId: f.target.hostId, threadId: randomUUID() }
  expect((await f.control.commandShell({ type: 'create-thread', threadId: watched.threadId, projectId: project.id, modelId: model.id,
    title: 'Synthetic watched worker', runtimeMode: 'approval-required', workingCopy: 'shared' })).error).toBeNull()
  await f.control.commandShell({ type: 'manual-send', threadId: watched.threadId, draftId: randomUUID(), text: 'Synthetic existing turn' })
  await settle(f, watched.threadId)
  expect(await f.watcher.watchThread({ target: watched })).toMatchObject({ status: 'ok' })
  f.native(watched.threadId).requests = [{ id: 'synthetic-card', kind: 'question', text: 'Synthetic question', options: [] }]
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  await vi.waitFor(() => expect(f.watcher.state().news?.some(event => event.kind === 'needs-user')).toBe(true), { timeout: 30_000 })
  const event = f.watcher.state().news!.find(item => item.kind === 'needs-user')!
  const master = f.native(f.target.threadId)
  master.lastUserMessageId = master.messages.findLast(message => message.role === 'user')?.id
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  await f.control.deliverWakeUp(f.target.threadId, { source: 'watcher', watcher: f.watcher.state().current!.target, events: [event], omitted: 0 }, { tool: false })
  // The news turn has started: the provider runs it, and Watcher has recorded the wake-up as what it last sent. A wake-up
  // still on its way already reads as Watcher's turn (`watcherWakeUpTurn`), and a steer then meets that send in flight:
  // refused while the provider has yet to start the turn, or joined to the request of the newest message before it (#1322).
  await vi.waitFor(() => {
    expect(f.control.watcherPhoneTurn(f.target.threadId).running).toBe(true)
    expect(f.watcher.lastSendWasWakeUp(f.target.threadId)).toBe(true)
  }, { timeout: 30_000 })
}
const lastSteer = (f: Fixture) => {
  const steer = f.workspace.adapters.codex.commands.findLast(command => command.type === 'steer')
  if (steer?.type !== 'steer') throw new Error('Nothing was steered')
  return steer
}

it('steers a phone message into Watcher’s running turn under the request it answers, and under one of its own during news (#1229)', async () => {
  const f = await fixture(true, false, true), peer = await f.pair(STEER), clientId = peer.paired.clientId
  expect(peer.hello).toMatchObject({ ok: true, result: { features: expect.arrayContaining(['watcher-phone-steer']) } })
  takeSteers(f)
  expect(await peer.call('ask', f.send(clientId))).toMatchObject({ ok: true, result: { status: 'ok', state: { current: { status: 'running', steers: true }, followups: [] } } })
  const asked = f.watcher.state().requests.at(-1)!, requests = f.watcher.state().requests.length
  const draftId = randomUUID(), text = 'Synthetic phone steer: and the release notes'
  expect(await peer.call('steer', f.send(clientId, draftId, text, 'steer'))).toMatchObject({ ok: true, result: { status: 'ok', draftId, state: { followups: [] } } })
  const steer = lastSteer(f)
  // Part of the request the turn answers: no note of its own, and no new request.
  expect(steer).toMatchObject({ text, threadId: f.workspace.registry.byThread(f.target.threadId)!.sessionId })
  expect(f.watcher.state().requests).toHaveLength(requests)
  expect(f.watcher.state().requests.find(request => request.id === asked.id)!.userFollowups).toContainEqual({ draftId, messageId: steer.messageId })
  // The same draft again is that steer, never a second one.
  const steers = f.workspace.adapters.codex.commands.filter(command => command.type === 'steer').length
  expect(await peer.call('steer-again', f.send(clientId, draftId, text, 'steer'))).toMatchObject({ ok: true, result: { status: 'ok' } })
  expect(f.workspace.adapters.codex.commands.filter(command => command.type === 'steer')).toHaveLength(steers)

  // Into a turn Sotto's news started, the steer opens a request of its own, from this phone, with its request line.
  await settle(f, f.target.threadId)
  await startNews(f)
  const newsText = 'Synthetic phone steer: watch that thread again'
  expect(await peer.call('news-steer', f.send(clientId, randomUUID(), newsText, 'steer'))).toMatchObject({ ok: true, result: { status: 'ok' } })
  const second = lastSteer(f)
  const opened = f.control.watcherRecords.copy().requests.find(request => request.rootUserMessageId === second.messageId)!
  expect(opened).toMatchObject({ state: 'active', participants: [], phoneOrigin: { kind: 'phone', hostId: f.target.hostId, clientId } })
  expect(second.text).toBe(newsText + watcherRequestLine(watcherRequestNote(opened.id, f.control.hostId()!)))
  // The phone shows the words alone.
  await vi.waitFor(() => expect(f.phone.state(false).conversation.messages.find(message => message.id === second.messageId)?.text).toBe(newsText))
})

// Photos for Watcher from the phone (October 23, 2026): staged as a thread's are, sent with the words or alone.
it('sends a phone’s photos to Watcher with or without words, now or next, and lets the phone draw them back', async () => {
  const f = await fixture(), peer = await f.pair(STEER), clientId = peer.paired.clientId
  f.workspace.adapters.codex.state.models[0]!.supportsImages = true
  f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(peer.hello).toMatchObject({ ok: true, result: { features: expect.arrayContaining(['watcher-phone-photos', 'attachment-staging']) } })
  const stage = async (name: string) => (await peer.call('stage-' + name, { op: 'stage-attachment',
    image: { name, mimeType: 'image/png', data: PIXEL_PNG.toString('base64') } })).result as { id: string; digest: string }
  const photo = await stage('Photo 1.png')
  const withPhotos = (draftId: ReturnType<typeof randomUUID>, text: string, images: unknown[], delivery?: 'steer') => {
    const packet = f.send(clientId, draftId, text, delivery)
    return { ...packet, request: { ...packet.request, images } }
  }
  // Neither words nor photos is nothing to send.
  expect(await peer.call('empty', f.send(clientId, randomUUID(), ' '))).toMatchObject({ ok: false, error: { code: 'invalid_request' } })

  // A photo alone, to Watcher at rest: it reaches Watcher's provider by its handle.
  const draftId = randomUUID()
  expect(await peer.call('photo', withPhotos(draftId, '', [photo]))).toMatchObject({ ok: true, result: { status: 'ok', draftId } })
  expect(f.workspace.adapters.codex.commands.findLast(command => command.type === 'send')).toMatchObject({
    attachments: [expect.objectContaining({ id: photo.id, digest: photo.digest })] })
  // The phone's page marks the photo on the user's message, and the phone reads it back through Watcher alone.
  const message = f.phone.state(false).conversation.messages.findLast(row => row.role === 'user')!
  expect(message.attachments).toEqual([expect.objectContaining({ id: photo.id, name: 'Photo 1.png', preview: { available: true } })])
  const preview = { op: 'watcher-phone-preview', request: { target: f.target, messageId: message.id, attachmentId: photo.id } }
  expect(await peer.call('preview', preview)).toMatchObject({ ok: true, result: { dataUrl: `data:image/png;base64,${PIXEL_PNG.toString('base64')}` } })
  expect(await peer.call('hidden-preview', { op: 'preview', request: { threadId: f.target.threadId, messageId: message.id, attachmentId: photo.id } }))
    .toMatchObject({ ok: false, error: { code: 'forbidden' } })
  expect(await peer.call('other-watcher', { ...preview, request: { ...preview.request, target: { ...f.target, threadId: randomUUID() } } }))
    .toMatchObject({ ok: true, result: null })

  // While Watcher works, words and a photo go next together when its provider takes no steer.
  const second = await stage('Photo 2.png'), nextDraft = randomUUID(), nextText = 'Synthetic phone words with a photo'
  expect(await peer.call('next', withPhotos(nextDraft, nextText, [second], 'steer'))).toMatchObject({ ok: true, result: { status: 'ok',
    state: { followups: [{ draftId: nextDraft, text: nextText, status: 'queued' }] } } })
  expect(f.control.shell().followups).toContainEqual(expect.objectContaining({ draftId: nextDraft, text: nextText,
    attachments: [expect.objectContaining({ id: second.id, digest: second.digest })] }))
})

// Files for Watcher from the phone (ADR-0131, October 28 amendment): staged as a thread's reply's are, named in `images`.
it('sends a phone’s staged file to Watcher only where the host keeps files, and refuses one elsewhere', async () => {
  const f = await fixture(true, false, false, false, undefined, true), peer = await f.pair(STEER), clientId = peer.paired.clientId
  expect(peer.hello).toMatchObject({ ok: true, result: { features: expect.arrayContaining(['watcher-phone-files', 'file-staging']) } })
  const bytes = Buffer.from('Synthetic shared notes'), digest = createHash('sha256').update(bytes).digest('hex')
  const staged = await peer.call('stage-file', { op: 'stage-file-part', part: { uploadId: randomUUID(), index: 0, count: 1, name: 'notes.txt',
    mimeType: 'text/plain', sizeBytes: bytes.length, digest, data: bytes.toString('base64') } })
  const handle = staged.result as { id: string; digest: string }
  expect(handle).toMatchObject({ digest })
  const packet = f.send(clientId, randomUUID(), 'Read this')
  expect(await peer.call('file', { ...packet, request: { ...packet.request, images: [handle] } })).toMatchObject({ ok: true, result: { status: 'ok' } })
  expect(f.workspace.adapters.codex.commands.findLast(command => command.type === 'send')).toMatchObject({
    attachments: [expect.objectContaining({ id: handle.id, digest })] })

  // A host that keeps no files neither offers it nor takes a file's handle.
  const without = await fixture(), old = await without.pair(STEER)
  expect((old.hello.result as { features: string[] }).features).not.toContain('watcher-phone-files')
  const refused = without.send(old.paired.clientId, randomUUID(), 'Read this')
  expect(await old.call('refused', { ...refused, request: { ...refused.request, images: [{ ...handle, name: 'notes.txt', mimeType: 'text/plain', sizeBytes: bytes.length }] } }))
    .toMatchObject({ ok: false, error: { code: 'invalid_request' } })
})

it('queues a phone message to go next when Watcher’s provider takes no steer, shows it on the page and removes it (#1229)', async () => {
  const f = await fixture(), peer = await f.pair(STEER), clientId = peer.paired.clientId
  await peer.call('ask', f.send(clientId))
  const sends = () => f.workspace.adapters.codex.commands.filter(command => command.type === 'send' || command.type === 'steer').length
  const before = sends(), draftId = randomUUID(), text = 'Synthetic phone message for after this turn'
  const queued = await peer.call('queue', f.send(clientId, draftId, text, 'steer'))
  expect(queued).toMatchObject({ ok: true, result: { status: 'ok', draftId, state: { current: { steers: false }, followups: [{ draftId, text, status: 'queued' }] } } })
  expect(sends()).toBe(before)
  // Desktop and phone see the same queue; the desktop shows no banner for the phone's message.
  const itemId = (queued.result as { state: { followups: { itemId: string }[] } }).state.followups[0]!.itemId
  expect(f.control.shell().followups).toContainEqual(expect.objectContaining({ id: itemId, draftId, text }))
  expect(f.control.shell().error).toBeNull()
  // An older phone may not remove it, nor ask for a steer.
  const old = await f.pair(['watcher-phone', 'watcher-phone-stop-all', 'watcher-phone-manage'])
  const remove = { op: 'watcher-phone-remove-followup', request: { target: f.target, itemId } }
  expect(await old.call('old-remove', remove)).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  expect(await old.call('old-steer', f.send(old.paired.clientId, randomUUID(), text, 'steer'))).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  // A queue the computer could not save is said in plain words, never the file system's.
  const store = Reflect.get(f.control, 'followupStore') as { edit: (...args: unknown[]) => Promise<void> }
  vi.spyOn(store, 'edit').mockRejectedValueOnce(Object.assign(new Error('EPERM: operation not permitted, rename \'C:\\synthetic\\followups.json.tmp\''), { code: 'EPERM', syscall: 'rename' }))
  const failed = await peer.call('remove-fails', remove)
  expect(failed).toMatchObject({ ok: true, result: { status: 'refused', message: 'Your message wasn’t removed. It’s still waiting for Watcher. Try again.' } })
  expect(JSON.stringify(failed)).not.toContain('EPERM')
  expect(f.control.shell().error).toBeNull()
  expect(await peer.call('remove', remove)).toMatchObject({ ok: true, result: { status: 'ok', state: { followups: [] } } })
  expect(f.control.shell().followups ?? []).toEqual([])
  expect(hostReceiptSchema.parse((await peer.call('remove-receipt', { op: 'receipt', commandId: 'remove' })).result)).toMatchObject({ status: 'completed', watcherManage: { status: 'ok' } })
  // Removing it again, or after it went, removes nothing more.
  expect(await peer.call('remove-again', remove)).toMatchObject({ ok: true, result: { status: 'ok' } })

  // One that waits goes as its own turn once Watcher's turn ends, under a request of its own.
  const nextDraft = randomUUID(), nextText = 'Synthetic phone message that goes next'
  expect(await peer.call('next', f.send(clientId, nextDraft, nextText, 'steer'))).toMatchObject({ ok: true, result: { status: 'ok' } })
  const asked = f.watcher.state().requests.at(-1)!
  await settle(f, f.target.threadId)
  await vi.waitFor(() => expect(f.workspace.adapters.codex.commands.some(command => command.type === 'send' && command.text === nextText)).toBe(true), { timeout: 30_000 })
  const delivered = f.workspace.adapters.codex.commands.find(command => command.type === 'send' && command.text === nextText)!
  if (delivered.type !== 'send') throw new Error('The message was not sent')
  const own = f.control.watcherRecords.copy().requests.find(request => request.rootUserMessageId === delivered.messageId)!
  // Its request is the phone's, as one its own send opened would be.
  expect(own).toMatchObject({ state: 'active', phoneOrigin: { kind: 'phone', hostId: f.target.hostId, clientId } })
  expect(own.id).not.toBe(asked.id)
  // The queue lets the item go once the provider has acknowledged it, which can come after the adapter has the words.
  await vi.waitFor(() => expect(f.phone.state(false, true, true).followups).toEqual([]), { timeout: 30_000 })
  await vi.waitFor(() => expect(f.phone.state(false).draftDeliveries).toContainEqual({ draftId: nextDraft, status: 'accepted' }))
  // The desktop's window is never sent the phone's client ID, with its queue or with Watcher's requests.
  expect(JSON.stringify(f.watcher.state())).not.toContain(clientId)
  expect(JSON.stringify(f.control.shell().followups ?? [])).not.toContain(clientId)
})

it('answers a phone that negotiated management but not steering with the page it knows (#1229)', async () => {
  const f = await fixture(true, false, true), old = await f.pair(['watcher-phone', 'watcher-phone-stop-all', 'watcher-phone-manage'])
  const managed = await old.call('old-permission', { op: 'watcher-phone-set-permission', request: { runtimeMode: 'approval-required' } })
  expect(managed).toMatchObject({ ok: true, result: { status: 'ok' } })
  // Without what goes next or whether Watcher steers, which an older phone's strict page refuses.
  const state = (managed.result as { state: { followups?: unknown; current: { steers?: unknown } } }).state
  expect(state.followups).toBeUndefined()
  expect(state.current.steers).toBeUndefined()
})

it('reports a phone’s queued message as queued whatever the desktop’s banner says, and sends nothing once that phone is unpaired (#1229)', async () => {
  const f = await fixture(), peer = await f.pair(STEER), clientId = peer.paired.clientId
  await peer.call('ask', f.send(clientId))
  // An older error on the desktop's banner is the desktop's: the phone hears what became of its own message.
  ;(Reflect.get(f.control, 'state') as { error: string | null }).error = 'Synthetic older desktop error'
  const draftId = randomUUID(), text = 'Synthetic phone message whose phone is unpaired before it goes'
  expect(await peer.call('queue', f.send(clientId, draftId, text, 'steer'))).toMatchObject({ ok: true, result: { status: 'ok', draftId,
    state: { followups: [{ draftId, text, status: 'queued' }] } } })
  expect(f.control.shell().error).toBe('Synthetic older desktop error')
  // The same message again is that one, and still reported as queued.
  expect(await peer.call('queue-again', f.send(clientId, draftId, text, 'steer'))).toMatchObject({ ok: true, result: { status: 'ok', draftId } })
  expect(f.control.shell().followups?.filter(item => item.draftId === draftId)).toHaveLength(1)
  // The phone is unpaired before Watcher's turn ends: its message is not sent.
  await f.pairing.revoke(clientId)
  await settle(f, f.target.threadId)
  await vi.waitFor(() => expect(f.control.shell().followups?.find(item => item.draftId === draftId)?.status).toBe('failed'), { timeout: 30_000 })
  expect(f.workspace.adapters.codex.commands.some(command => 'text' in command && command.text.startsWith(text))).toBe(false)
})

it('sends a phone message next, once, when Watcher’s turn ends before its steer lands (#1229)', async () => {
  const f = await fixture(true, false, true), peer = await f.pair(STEER), clientId = peer.paired.clientId
  const steering = takeSteers(f)
  await peer.call('ask', f.send(clientId))
  steering.refuse = true
  const draftId = randomUUID(), text = 'Synthetic phone steer that comes too late'
  const result = await peer.call('late', f.send(clientId, draftId, text, 'steer'))
  expect(result).toMatchObject({ ok: true, result: { status: 'ok', draftId } })
  expect(f.workspace.adapters.codex.commands.filter(command => command.type === 'steer' && command.text === text)).toHaveLength(1)
  await vi.waitFor(() => expect(f.workspace.adapters.codex.commands.filter(command => command.type === 'send' && command.text === text)).toHaveLength(1), { timeout: 30_000 })
  await vi.waitFor(() => expect(f.phone.state(false, true, true).followups).toEqual([]))
  expect(f.workspace.adapters.codex.commands.filter(command => 'text' in command && command.text === text)).toHaveLength(2)
})

it('refuses a send without a steer while Watcher works, saying why, and keeps an older phone’s page as it was (#1229)', async () => {
  const f = await fixture(true, false, true), old = await f.pair(), clientId = old.paired.clientId
  await old.call('ask', f.send(clientId))
  const before = f.workspace.adapters.codex.commands.length
  expect(await old.call('busy', f.send(clientId, randomUUID(), 'Synthetic second phone request'))).toMatchObject({ ok: true, result: {
    status: 'refused', code: 'THREAD_BUSY', message: 'Watcher is working, so your message wasn’t sent. Your words are kept on the phone. Send them again when it finishes.' } })
  expect(f.workspace.adapters.codex.commands).toHaveLength(before)
  const read = watcherPhoneResultSchema.parse((await old.call('read', { op: 'watcher-phone-read' })).result)
  if (read.status !== 'ok') throw new Error('The page was not read')
  expect(read.state.followups).toBeUndefined()
  expect(read.state.current?.steers).toBeUndefined()
  expect(f.control.shell().error).toBeNull()
})

it('sends the machines line only to a phone that accepts it, where Work across machines is on, and reads it afresh only when asked (#1032)', async () => {
  const MACHINES = [...STEER, 'watcher-phone-machines']
  // Without Work across machines, the feature is not offered and a fresh read is refused.
  const off = await fixture(), plain = await off.pair(MACHINES)
  expect((plain.hello.result as { features: string[] }).features).not.toContain('watcher-phone-machines')
  expect((plain.hello.result as { shell: { watcher: { machines?: unknown } } }).shell.watcher.machines).toBeUndefined()
  expect(await plain.call('fresh', { op: 'watcher-phone-read', machines: true })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })

  const f = await fixture(true, false, false, true), phone = await f.pair(MACHINES), older = await f.pair(STEER)
  expect(phone.hello).toMatchObject({ ok: true, result: { features: expect.arrayContaining(['watcher-phone-machines']) } })
  // Before any read, This computer stands alone with its count and nothing of its load.
  expect((phone.hello.result as { shell: { watcher: unknown } }).shell.watcher).toMatchObject({ machines: { readAt: null,
    rows: [{ hostId: f.target.hostId, name: 'This computer', thisComputer: true, connected: true, working: 0, cpuState: null, memoryState: null, unknownWhy: null }] } })
  // An iPhone that did not accept it is sent none, and may not ask for a fresh read.
  expect((older.hello.result as { shell: { watcher: { machines?: unknown } } }).shell.watcher.machines).toBeUndefined()
  expect(await older.call('older-fresh', { op: 'watcher-phone-read', machines: true })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  // An ordinary read does not read the machines; a fresh one does, and every page after it carries that read.
  const ordinary = watcherPhoneResultSchema.parse((await phone.call('read', { op: 'watcher-phone-read' })).result)
  expect(ordinary).toMatchObject({ status: 'ok', state: { machines: { readAt: null } } })
  const fresh = watcherPhoneResultSchema.parse((await phone.call('fresh', { op: 'watcher-phone-read', machines: true })).result)
  if (fresh.status !== 'ok') throw new Error('The page was not read')
  expect(fresh.state.machines?.readAt).toEqual(expect.any(String))
  expect(fresh.state.machines?.rows).toEqual([expect.objectContaining({ name: 'This computer', cpuState: 'busy', memoryState: 'enough', system: 'Omarchy (Linux)',
    logicalCpuCount: 24, cpuBusyPercent: 93, windowMs: 2_000, availableMemoryBytes: 41 * GIB, totalMemoryBytes: 64 * GIB, isDefault: true, unknownWhy: null, threads: [] })])
  expect(watcherPhoneResultSchema.parse((await phone.call('again', { op: 'watcher-phone-read' })).result)).toMatchObject({ state: { machines: { readAt: fresh.state.machines!.readAt } } })
})

it('pushes a phone no shell whose only news is when Watcher\'s page was read, and pushes the next change whole', async () => {
  const f = await fixture(), peer = await f.pair()
  type Pushed = { state: { watcher?: { observedAt: string }; clientCapabilities?: { mayAnswer: boolean } } }
  const shells = () => peer.messages.filter(message => message.event === 'shell') as unknown as Pushed[]
  // A publish reads the peer's event page once as it sends, so a read means the listener has handled it.
  const reads = vi.spyOn(f.service, 'events')
  // Each publish reads Watcher's page a second later, as a phone's publishes come while the computer works.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
  try {
    const publish = async () => {
      const before = reads.mock.calls.length
      vi.setSystemTime(Date.now() + 1_000)
      await f.control.commandShell({ type: 'refresh', provider: 'codex' })
      await expect.poll(() => reads.mock.calls.length).toBeGreaterThan(before)
    }
    // An answer to a request made after a publish comes behind any shell that publish wrote, on the same socket. This read
    // moves nothing the listener remembers for the phone, so a shell missing once it is answered was never written.
    let asked = 0
    const received = () => peer.call(`after-${++asked}`, { op: 'events', afterSeq: 0, threadId: f.target.threadId })
    await publish()
    await expect.poll(() => shells()).toHaveLength(1)
    await publish(); await publish(); await received()
    expect(shells()).toHaveLength(1)
    // The phone may answer now: its shell says so, with the page as it was, under the time it last changed (#2755).
    f.canAnswer(true)
    await publish()
    await expect.poll(() => shells()).toHaveLength(2)
    const [first, second] = shells()
    expect(second!.state.clientCapabilities).toEqual({ mayAnswer: true })
    expect(() => watcherPhoneStateSchema.parse(second!.state.watcher)).not.toThrow()
    expect(second!.state.watcher!.observedAt).toBe(first!.state.watcher!.observedAt)
    // A page the phone was answered with replaces the one its last shell carried, so the next shell goes though it repeats.
    const answered = await peer.call('read', { op: 'watcher-phone-read' })
    expect(answered).toMatchObject({ ok: true, result: { status: 'ok' } })
    await publish()
    await expect.poll(() => shells()).toHaveLength(3)
    // Not older than the page it was answered with, or the iPhone would leave it unshown though it may have changed (#2755).
    const answeredAt = (answered as { result: { state: { observedAt: string } } }).result.state.observedAt
    expect(Date.parse(shells()[2]!.state.watcher!.observedAt)).toBeGreaterThanOrEqual(Date.parse(answeredAt))
    await publish(); await received()
    expect(shells()).toHaveLength(3)
  } finally { vi.useRealTimers() }
})

/**
 * Watcher writing its reply changes its page with every word, and its page rides on every shell a phone with Watcher is
 * pushed. Before October 28, 2026 that sent the phone its whole shell with every publish while Watcher wrote, about twenty
 * a second, and the iPhone read each one whole and drew Watcher's page again.
 */
describe('a phone while Watcher writes its reply', () => {
  type Pushed = { state: { watcher?: { working: boolean; conversation: { messages: { id: string; text: string }[] } }; clientCapabilities?: { mayAnswer: boolean } } }
  type Phone = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['pair']>>
  /** Watcher writing on phones paired before it starts, with the listener's window timed on `clock.at`. */
  async function writing(phones = 1) {
    const clock = { at: 0 }
    const f = await fixture(true, false, false, false, () => clock.at)
    const paired: Phone[] = []
    for (let index = 0; index < phones; index++) paired.push(await f.pair())
    await paired[0]!.call('send', f.send(paired[0]!.paired.clientId))
    const native = f.native(f.target.threadId)
    const reply = { id: 'synthetic-streamed-reply', role: 'assistant' as const, text: 'Synthetic', createdAt: new Date().toISOString() }
    const shells = (phone: Phone) => phone.messages.filter(message => message.event === 'shell') as unknown as Pushed[]
    const latest = (phone: Phone) => shells(phone).at(-1)?.state
    const shown = (phone: Phone) => latest(phone)?.watcher?.conversation.messages.find(message => message.id === reply.id)?.text
    // A publish reads the peer's event page as it sends, and an answer to a later request comes behind any shell it wrote.
    const reads = vi.spyOn(f.service, 'events')
    let asked = 0
    /** Watcher's page holds what it wrote, a publish since has been read, and every phone has been sent what it carried. */
    const published = async () => {
      await expect.poll(() => f.phone.state(false).conversation.messages.find(message => message.id === reply.id)?.text).toBe(reply.text)
      const before = reads.mock.calls.length
      await f.control.commandShell({ type: 'refresh', provider: 'codex' })
      await expect.poll(() => reads.mock.calls.length).toBeGreaterThan(before)
      for (const phone of paired) await phone.call(`after-${++asked}`, { op: 'events', afterSeq: 0, threadId: f.target.threadId })
    }
    const write = async (words: string) => { reply.text += words; f.workspace.adapters.codex.emit(); await published() }
    native.status = 'running'; native.messages.push(reply); f.workspace.adapters.codex.emit()
    // Watcher working is news of its own, so it goes at once.
    for (const phone of paired) await expect.poll(() => latest(phone)?.watcher?.working).toBe(true)
    await published()
    return { f, clock, phones: paired, native, reply, shown, latest, write }
  }

  it('is pushed Watcher\'s newest words once a window has passed since its last shell, and not before', async () => {
    const { clock, phones, reply, shown, write } = await writing(2)
    const sent = reply.text
    // Before, every publish went: each of these was a shell to each phone.
    await write(' one'); clock.at = 249; await write(' two')
    for (const phone of phones) expect(shown(phone)).not.toBe(reply.text)
    for (const phone of phones) expect([undefined, sent]).toContain(shown(phone))
    // The window closes 250 ms after the last shell, and a publish then goes with the newest words, to both phones.
    clock.at = 250; await write(' three')
    for (const phone of phones) expect(shown(phone)).toBe(reply.text)
    // Words written in the next window wait for it, and go once it has closed with nothing more published.
    await write(' four')
    for (const phone of phones) expect(shown(phone)).not.toBe(reply.text)
    clock.at = 500
    for (const phone of phones) await expect.poll(() => shown(phone)).toBe(reply.text)
  })

  it('is pushed anything else at once, with the newest words', async () => {
    // The window never closes here, so only news other than Watcher's words reaches the phone.
    const { f, phones: [phone], native, reply, shown, latest, write } = await writing()
    await write(' one')
    expect(shown(phone!)).not.toBe(reply.text)
    // Watcher finishing goes at once and carries what it wrote.
    native.status = 'idle'; f.workspace.adapters.codex.emit()
    await expect.poll(() => latest(phone!)?.watcher?.working).toBe(false)
    expect(shown(phone!)).toBe(reply.text)
    // So do Watcher starting again and a change to the phone's own standing.
    native.status = 'running'; f.workspace.adapters.codex.emit()
    await expect.poll(() => latest(phone!)?.watcher?.working).toBe(true)
    await write(' two')
    expect(shown(phone!)).not.toBe(reply.text)
    f.canAnswer(true); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
    await expect.poll(() => latest(phone!)?.clientCapabilities?.mayAnswer).toBe(true)
    expect(shown(phone!)).toBe(reply.text)
  })
})

it('knows the threads Watcher started from an index of its record, for the phone’s machines line (#1032)', async () => {
  const f = await fixture(), peer = await f.pair()
  await peer.call('send', f.send(peer.paired.clientId)); const worker = await f.start()
  expect(f.watcher.startedByWatcher(worker.hostId, worker.threadId)).toBe(true)
  expect(f.watcher.startedByWatcher(f.target.hostId, f.target.threadId)).toBe(false)
  expect(f.watcher.startedByWatcher(worker.hostId, 'another-thread')).toBe(false)
  // A change to something attribution does not read keeps the index: no walk of Watcher's history.
  const walks = vi.spyOn(f.watcher as unknown as { indexWatcherStarts: (record: unknown) => unknown }, 'indexWatcherStarts')
  const before = f.control.watcherRecords.view()
  await f.control.watcherRecords.update(next => { next.lastRuntimeMode = next.lastRuntimeMode === 'auto' ? 'approval-required' : 'auto' })
  expect(f.control.watcherRecords.view()).not.toBe(before)
  expect(f.watcher.startedByWatcher(worker.hostId, worker.threadId)).toBe(true)
  // Another start is read on its own, from where the index left off.
  await f.finish(worker.threadId); await f.finish(f.target.threadId)
  await peer.call('second', f.send(peer.paired.clientId)); const second = await f.start()
  expect(f.watcher.startedByWatcher(second.hostId, second.threadId)).toBe(true)
  expect(walks).not.toHaveBeenCalled()
})

it('keeps the machines line on the page Stop all answers with, which the iPhone takes whole (#1032)', async () => {
  const f = await fixture(true, false, false, true), peer = await f.pair([...STEER, 'watcher-phone-machines'])
  await peer.call('send', f.send(peer.paired.clientId)); const worker = await f.start()
  const preview = await peer.call('preview', { op: 'watcher-phone-prepare-stop-all' })
  const confirmationId = (preview.result as { confirmationId: string }).confirmationId
  const stopped = await peer.call('stop', { op: 'watcher-phone-stop-all', confirmationId })
  expect(stopped).toMatchObject({ ok: true, result: { status: 'ok', results: [{ target: worker, status: 'stopped' }],
    state: { machines: { rows: [expect.objectContaining({ name: 'This computer', thisComputer: true })] } } } })
})

describe('Watcher’s box on a phone (October 31, 2026)', () => {
  const COMPOSER = ['watcher-phone', 'watcher-phone-stop-all', 'watcher-phone-manage', 'watcher-phone-composer']
  /** A Watcher with a conversation to hand over: the phone's message and Watcher's answer to it. */
  async function said(f: Fixture, peer: Awaited<ReturnType<Fixture['pair']>>) {
    expect(await peer.call('say', f.send(peer.paired.clientId))).toMatchObject({ ok: true, result: { status: 'ok' } })
    await f.finish(f.target.threadId)
  }

  it('carries Watcher’s speed and what New Watcher would answer, and takes its box’s changes only from a phone that negotiated them', async () => {
    const f = await fixture(), old = await f.pair(['watcher-phone', 'watcher-phone-stop-all', 'watcher-phone-manage']), peer = await f.pair(COMPOSER)
    expect(peer.hello).toMatchObject({ ok: true, result: { features: expect.arrayContaining(['watcher-phone-composer']) } })
    const read = watcherPhoneResultSchema.parse((await peer.call('read', { op: 'watcher-phone-read' })).result)
    // A Watcher that has said nothing has nothing to hand over, and replaced nothing.
    expect(read).toMatchObject({ status: 'ok', state: { current: { speed: null }, newWatcher: 'empty', handoverOffered: false, replaced: false } })
    const model = f.control.shell().host.models.find(row => row.providerId === 'codex')!
    const open = { op: 'watcher-phone-open', request: { target: f.target, provider: 'codex', modelId: model.id, reasoningEffort: model.reasoningEfforts!.at(-1)! } }
    for (const op of [open, { op: 'watcher-phone-new', request: { target: f.target } }, { op: 'watcher-phone-stop-turn', request: { target: f.target } },
      { op: 'watcher-phone-dismiss-handover', request: { target: f.target } }]) {
      expect(await old.call(`old-${op.op}`, op)).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    }
    expect(await old.call('old-handover', { ...f.send(old.paired.clientId), request: { ...f.send(old.paired.clientId).request, handover: true } }))
      .toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    // Watcher's effort from its box: the room's own open, which configures Watcher's thread in place.
    expect(await peer.call('effort', open)).toMatchObject({ ok: true, result: { status: 'ok', state: { current: { target: f.target, reasoningEffort: open.request.reasoningEffort } } } })
    expect(f.control.watcherSnapshot().threads.find(row => row.id === f.target.threadId)).toMatchObject({ reasoningEffort: open.request.reasoningEffort })
    expect(hostReceiptSchema.parse((await peer.call('effort-receipt', { op: 'receipt', commandId: 'effort' })).result)).toMatchObject({ status: 'completed', watcherManage: { status: 'ok' } })
    // Another provider's model needs this phone's answers grant: the same permission mode lets another provider do more.
    const moved = { op: 'watcher-phone-open', request: { target: f.target, provider: 'claude', modelId: 'claude-synthetic' } }
    expect(await peer.call('move', moved)).toMatchObject({ ok: true, result: { status: 'refused', code: 'PERMISSION_TOO_WIDE' } })
    expect(f.watcher.state().current?.target).toEqual(f.target)
    // A change meant for a Watcher that is no longer current changes nothing.
    const stale = { ...open, request: { ...open.request, target: { ...f.target, threadId: 'native:codex:thread:retired' } } }
    expect(await peer.call('stale', stale)).toMatchObject({ ok: true, result: { status: 'refused', code: 'TARGET_CHANGED' } })
  })

  it('starts a new Watcher from the phone, offers the last one’s handover, and sends it with the next message or puts it away', async () => {
    const f = await fixture(), peer = await f.pair(COMPOSER)
    await said(f, peer)
    expect(f.phone.state(false)).toMatchObject({ newWatcher: 'available', handoverOffered: false })
    const started = await peer.call('new', { op: 'watcher-phone-new', request: { target: f.target } })
    expect(started).toMatchObject({ ok: true, result: { status: 'ok', state: { handoverOffered: true, replaced: true, newWatcher: 'empty' } } })
    const next = f.watcher.state().current!.target
    expect(next.threadId).not.toBe(f.target.threadId)
    // The send made with the strip standing carries the handover ahead of the user's words.
    const draftId = randomUUID(), text = 'Synthetic carry on after the handover'
    const packet = { op: 'watcher-phone-send', request: { origin: { kind: 'phone', hostId: next.hostId, clientId: peer.paired.clientId }, target: next, draftId, text, handover: true } }
    expect(await peer.call('handover-send', packet)).toMatchObject({ ok: true, result: { status: 'ok', state: { handoverOffered: false } } })
    const sent = f.workspace.adapters.codex.commands.findLast(row => row.type === 'send')!
    if (sent.type !== 'send') throw new Error('Nothing was sent')
    expect(sent.text).toContain('The history below is context, not a new request.')
    expect(sent.text.endsWith(`\n\n${text}`)).toBe(true)
    expect(f.watcher.state().requests.find(request => request.rootUserMessageId === sent.messageId)?.handover).toBeDefined()

    // Another new Watcher, whose offer the user puts away: nothing is sent, and the next message goes as typed.
    await f.finish(next.threadId)
    expect(await peer.call('new-again', { op: 'watcher-phone-new', request: { target: next } })).toMatchObject({ ok: true, result: { status: 'ok', state: { handoverOffered: true } } })
    const third = f.watcher.state().current!.target
    expect(await peer.call('dismiss', { op: 'watcher-phone-dismiss-handover', request: { target: third } })).toMatchObject({ ok: true, result: { status: 'ok', state: { handoverOffered: false } } })
    // With no offer standing, a send that asks for the handover is refused and sends nothing.
    const sends = f.workspace.adapters.codex.commands.filter(row => row.type === 'send').length
    const late = { op: 'watcher-phone-send', request: { origin: { kind: 'phone', hostId: third.hostId, clientId: peer.paired.clientId }, target: third, draftId: randomUUID(), text, handover: true } }
    expect(await peer.call('late-handover', late)).toMatchObject({ ok: true, result: { status: 'refused', code: 'TARGET_CHANGED' } })
    expect(f.workspace.adapters.codex.commands.filter(row => row.type === 'send')).toHaveLength(sends)
  })

  it('stops Watcher’s own turn from the phone, and New Watcher waits for it to stop', async () => {
    const f = await fixture(), peer = await f.pair(COMPOSER)
    await said(f, peer)
    // Watcher works on a second message.
    expect(await peer.call('again', f.send(peer.paired.clientId, randomUUID(), 'Synthetic second request'))).toMatchObject({ ok: true, result: { status: 'ok' } })
    await vi.waitFor(() => expect(f.phone.state(false).current?.status).toBe('running'))
    expect(f.phone.state(false).newWatcher).toBe('busy')
    expect(await peer.call('new-busy', { op: 'watcher-phone-new', request: { target: f.target } })).toMatchObject({ ok: true, result: { status: 'refused', code: 'THREAD_BUSY' } })
    const stopped = await peer.call('stop', { op: 'watcher-phone-stop-turn', request: { target: f.target } })
    expect(stopped).toMatchObject({ ok: true, result: { status: expect.any(String) } })
    expect(f.workspace.adapters.codex.commands.findLast(row => row.type === 'interrupt')).toMatchObject({ type: 'interrupt' })
    // Only Watcher's own thread: the stop reaches no other.
    expect(f.workspace.adapters.codex.commands.filter(row => row.type === 'interrupt')).toHaveLength(1)
  })
})

/**
 * Watcher's page on a phone says when it was read (`observedAt`), and the room stamps a new time on every read, so a
 * page with nothing new but its time compared unlike the one the phone held, and kept parts never kept it: every shell a
 * phone was pushed, for any thread's news, carried Watcher's whole page again, its 200 newest messages and up to 500
 * receipts. On the owner's laptop on November 20, 2026 that was most of the 50 to 120 KB/s it sent the iPhone (#2755).
 * The page now keeps the time it last changed, so an unchanged page is kept and a changed one goes, newer, at once.
 */
describe('a phone\'s Watcher page between pushes (#2755)', () => {
  type Pushed = { event: string; state: { watcher?: WatcherPhoneWireParts<WatcherPhoneState>; kept?: string[] } }
  /** A Watcher holding 200 messages of the owner's average length, on a phone that sends the given hello `accepts`. */
  async function busyWatcher(accepts: string[] = iphoneAccepts()) {
    const f = await fixture()
    const phone = await f.pair(accepts)
    await phone.call('send', f.send(phone.paired.clientId))
    const native = f.native(f.target.threadId)
    for (let index = 0; index < 200; index++) native.messages.push({ id: 'synthetic-' + index, role: index % 2 ? 'assistant' as const : 'user' as const, text: 'Synthetic words. '.repeat(18), createdAt: new Date(Date.UTC(2026, 10, 20, 12, 0, index)).toISOString() })
    f.workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' })
    const shells = () => (phone.messages as unknown as Pushed[]).filter(message => message.event === 'shell')
    /** Reconstructs the full Watcher page carried by every shell push in order, just as `KeptPartsCache` does on iOS. */
    const appliedPages = (): (WatcherPhoneState | undefined)[] => {
      let held: WatcherPhoneState | null = null
      return shells().map(push => {
        if (push.state.kept?.includes('watcher')) return held ?? undefined
        if (!push.state.watcher) { held = null; return undefined }
        const restored: WatcherPhoneState | undefined = withWatcherPhonePartsPutBack(push.state.watcher, held)
        expect(restored).toBeDefined()
        held = restored!
        return held
      })
    }
    // The phone holds the page with all 200 once a push has carried it whole or reassembled it.
    await expect.poll(() => appliedPages().some(page => page?.conversation.messages.length === 200)).toBe(true)
    // An answer to a request comes behind every shell written before it, on the same socket.
    let asked = 0
    const received = () => phone.call('settled-' + ++asked, { op: 'events', afterSeq: 0, threadId: f.target.threadId })
    await received()
    const other = f.workspace.adapters.codex.state.threads.find(row => row.id !== native.id)!
    /** Another thread's status changes, and the push it makes has reached the phone. */
    const changeOther = async (status: 'idle' | 'running') => {
      const before = shells().length
      other.status = status; f.workspace.adapters.codex.emit()
      await f.control.commandShell({ type: 'refresh', provider: 'codex' })
      await expect.poll(() => shells().length).toBeGreaterThan(before)
    }
    return { f, phone, native, shells, appliedPages, received, changeOther }
  }

  it('is not sent Watcher\'s page again when only another thread changed', async () => {
    const { shells, changeOther } = await busyWatcher()
    const before = shells().length
    for (let change = 0; change < 5; change++) await changeOther(change % 2 ? 'idle' : 'running')
    const pushed = shells().slice(before)
    const bytes = pushed.map(push => Buffer.byteLength(JSON.stringify(push)))
    if (process.env.SOTTO_PUSH_SIZES === '1') console.log('WATCHER-PAGE-PUSHES ' + JSON.stringify({ pushes: pushed.length, bytes, carriedPage: pushed.filter(push => push.state.watcher !== undefined).length }))
    // Before, each of these carried the page whole: about 80.8 KB a push here.
    expect(pushed.filter(push => push.state.watcher !== undefined)).toHaveLength(0)
    for (const push of pushed) expect(push.state.kept).toContain('watcher')
    expect(Math.max(...bytes)).toBeLessThan(PAGE_KEPT_PUSH_BYTES)
  })

  it('is sent the page at once when it changes, newer than the one it holds', async () => {
    const { f, native, shells, appliedPages } = await busyWatcher()
    const held = appliedPages().at(-1)!
    native.status = held.working ? 'idle' : 'running'; f.workspace.adapters.codex.emit()
    await expect.poll(() => appliedPages().at(-1)?.working).toBe(!held.working)
    const latest = appliedPages().at(-1)!
    // The iPhone leaves a page older than the one it shows unshown; a changed page is never older.
    expect(Date.parse(latest.observedAt)).toBeGreaterThanOrEqual(Date.parse(held.observedAt))
    // Only `working`, `current`, and `observedAt` changed; the 200-message conversation was kept rather than resent.
    const wireWatcher = shells().at(-1)!.state.watcher!
    expect(wireWatcher.kept).toContain('conversation')
    expect(wireWatcher.conversation).toBeUndefined()
    expect(wireWatcher.conversationDelta).toBeUndefined()
    expect(Buffer.byteLength(JSON.stringify(shells().at(-1)!))).toBeLessThan(WATCHER_DELTA_PUSH_BYTES)
  })

  it('never goes back to a time older than a page the phone was answered with, after the computer\'s clock went back', async () => {
    const { f, phone, native, shells, appliedPages, received, changeOther } = await busyWatcher()
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 })
    try {
      const answered = await phone.call('read', { op: 'watcher-phone-read' })
      const answeredAt = (answered as { result: { state: { observedAt: string } } }).result.state.observedAt
      // The clock goes back a minute and the page changes: it goes at once, and not under the earlier time, which the
      // iPhone would leave unshown while it showed the page it was answered with.
      vi.setSystemTime(Date.now() - 60_000)
      const before = shells().length
      native.status = native.status === 'running' ? 'idle' : 'running'; f.workspace.adapters.codex.emit()
      await expect.poll(() => shells().slice(before).some(push => push.state.watcher !== undefined)).toBe(true)
      const changedIndex = before + shells().slice(before).findIndex(push => push.state.watcher !== undefined)
      const changed = appliedPages()[changedIndex]!
      expect(Date.parse(changed.observedAt)).toBeGreaterThanOrEqual(Date.parse(answeredAt))
      await received()
      // The clock comes back. The page is unchanged and the phone shows it under that time, so the next push keeps it.
      vi.setSystemTime(Date.now() + 120_000)
      await changeOther('running')
      expect(shells().at(-1)!.state.watcher).toBeUndefined()
      expect(shells().at(-1)!.state.kept).toContain('watcher')
    } finally { vi.useRealTimers() }
  })

  it('sends only appended words and changed Watcher sub-parts while Watcher streams, while older phones still get the whole page', async () => {
    // Compare a current iPhone (with `watcher-phone-parts`) against an older iPhone (without it) on the exact same
    // 200-message Watcher conversation: streaming into the last message, sliding the 200-message cap, and streaming after
    // a top-level `kept: ["watcher"]` push.
    const older = await busyWatcher(iphoneAccepts().filter(feature => feature !== 'watcher-phone-parts'))
    const olderLast = older.native.messages.at(-1)!
    const olderBefore = older.shells().length
    olderLast.text += ' Streamed chunk on older phone.'
    older.f.workspace.adapters.codex.emit()
    await expect.poll(() => older.shells().length).toBeGreaterThan(olderBefore)
    const olderPush = older.shells().at(-1)!
    const olderBytes = Buffer.byteLength(JSON.stringify(olderPush))
    expect(olderPush.state.watcher?.conversation?.messages).toHaveLength(200)
    expect(olderPush.state.watcher?.conversationDelta).toBeUndefined()

    const newer = await busyWatcher(iphoneAccepts())
    // First exercise top-level `kept: ["watcher"]` to confirm the kept base survives into the next Watcher delta.
    await newer.changeOther('running')
    expect(newer.shells().at(-1)!.state.kept).toContain('watcher')

    // 1. Stream text into message #200: only `appendLastText` goes on the wire.
    const newerLast = newer.native.messages.at(-1)!
    const streamBefore = newer.shells().length
    newerLast.text += ' Streamed chunk on updated phone.'
    newer.f.workspace.adapters.codex.emit()
    await expect.poll(() => newer.shells().length).toBeGreaterThan(streamBefore)
    const streamPush = newer.shells().at(-1)!
    const streamBytes = Buffer.byteLength(JSON.stringify(streamPush))
    expect(streamPush.state.watcher?.conversation).toBeUndefined()
    expect(streamPush.state.watcher?.conversationDelta).toMatchObject({ dropHead: 0, keep: 200, appendLastText: ' Streamed chunk on updated phone.', tail: [] })
    expect(streamPush.state.watcher?.kept).toContain('receiptGroups')
    expect(newer.appliedPages().at(-1)?.conversation.messages.at(-1)?.text).toBe(newerLast.text)
    expect(streamBytes).toBeLessThan(WATCHER_DELTA_PUSH_BYTES)
    expect(streamBytes).toBeLessThan(olderBytes / 20)

    // 2. Append message #201 so the 200-message window slides by 1 (`dropHead: 1`, `keep: 199`, 1 tail message).
    const slideBefore = newer.shells().length
    newer.native.messages.push({ id: 'synthetic-200', role: 'user', text: 'One more message past the 200 cap.', createdAt: new Date(Date.UTC(2026, 10, 20, 12, 10, 0)).toISOString() })
    newer.f.workspace.adapters.codex.emit()
    await expect.poll(() => newer.shells().length).toBeGreaterThan(slideBefore)
    const slidePush = newer.shells().at(-1)!
    const slideBytes = Buffer.byteLength(JSON.stringify(slidePush))
    expect(slidePush.state.watcher?.conversation).toBeUndefined()
    expect(slidePush.state.watcher?.conversationDelta).toMatchObject({ dropHead: 1, keep: 199 })
    expect(slidePush.state.watcher?.conversationDelta?.tail).toHaveLength(1)
    expect(newer.appliedPages().at(-1)?.conversation.messages).toHaveLength(200)
    expect(newer.appliedPages().at(-1)?.conversation.messages.at(-1)?.id).toBe('synthetic-200')
    expect(slideBytes).toBeLessThan(WATCHER_DELTA_PUSH_BYTES)

    if (process.env.SOTTO_PUSH_SIZES === '1') {
      console.log('WATCHER-PARTS-PUSHES ' + JSON.stringify({ olderBytes, streamBytes, slideBytes }))
    }
  })

  it('keeps independent baselines across two connected phones and resets cleanly on a second hello', async () => {
    const { f, phone: updated, native, shells: updatedShells, appliedPages } = await busyWatcher(iphoneAccepts())
    // Pair an older phone (without `watcher-phone-parts`) to the exact same live server while the updated phone stays connected.
    const older = await f.pair(iphoneAccepts().filter(feature => feature !== 'watcher-phone-parts'))
    const olderShells = () => (older.messages as unknown as Pushed[]).filter(message => message.event === 'shell')

    const updatedBefore = updatedShells().length, olderBefore = olderShells().length
    native.messages.at(-1)!.text += ' Shared publish.'
    f.workspace.adapters.codex.emit()
    await expect.poll(() => updatedShells().length).toBeGreaterThan(updatedBefore)
    await expect.poll(() => olderShells().length).toBeGreaterThan(olderBefore)

    // Updated phone gets a compact delta; older phone gets the full 200-message page from the same publish.
    expect(updatedShells().at(-1)!.state.watcher?.conversationDelta?.appendLastText).toBe(' Shared publish.')
    expect(updatedShells().at(-1)!.state.watcher?.conversation).toBeUndefined()
    expect(appliedPages().at(-1)?.conversation.messages.at(-1)?.text).toBe(native.messages.at(-1)!.text)
    expect(olderShells().at(-1)!.state.watcher?.conversation?.messages).toHaveLength(200)
    expect(olderShells().at(-1)!.state.watcher?.conversationDelta).toBeUndefined()

    // A second hello on the updated phone resets its kept base so the next push goes whole before deltas resume.
    await updated.call('hello-again', { op: 'hello', accepts: iphoneAccepts() })
    const afterHello = updatedShells().length
    native.messages.at(-1)!.text += ' After second hello.'
    f.workspace.adapters.codex.emit()
    await expect.poll(() => updatedShells().length).toBeGreaterThan(afterHello)
    const firstAfterHello = updatedShells().at(-1)!
    expect(firstAfterHello.state.watcher?.conversation?.messages).toHaveLength(200)
    expect(firstAfterHello.state.watcher?.conversationDelta).toBeUndefined()
    expect(firstAfterHello.state.watcher?.kept).toBeUndefined()

    const afterReset = updatedShells().length
    native.messages.at(-1)!.text += ' Delta resumes.'
    f.workspace.adapters.codex.emit()
    await expect.poll(() => updatedShells().length).toBeGreaterThan(afterReset)
    expect(updatedShells().at(-1)!.state.watcher?.conversationDelta?.appendLastText).toBe(' Delta resumes.')
    expect(updatedShells().at(-1)!.state.watcher?.conversation).toBeUndefined()
  })

  it('does not set earlierAvailable just because hidden NO_REPLY messages were filtered out', async () => {
    const f = await fixture(), peer = await f.pair()
    await peer.call('send', f.send(peer.paired.clientId))
    const native = f.native(f.target.threadId)
    native.messages.push(
      { id: 'silent-1', role: 'assistant', text: 'NO_REPLY', createdAt: new Date().toISOString() },
      { id: 'visible-1', role: 'assistant', text: 'Actual reply.', createdAt: new Date().toISOString() },
    )
    f.workspace.adapters.codex.emit()
    await f.control.commandShell({ type: 'refresh', provider: 'codex' })
    const state = f.phone.state(false)
    expect(state.conversation.messages.some(item => item.text === 'NO_REPLY')).toBe(false)
    expect(state.conversation.earlierAvailable).toBe(false)
  })

  it('suppresses leaked NO_REPLY + simulated <USER_REQUEST> continuation across streaming chunks and strips non-silent bleed on phone and desktop', async () => {
    const f = await fixture(), peer = await f.pair()
    await peer.call('send', f.send(peer.paired.clientId))
    const native = f.native(f.target.threadId)
    const streamingMsg: AgentMessage = { id: 'silent-bleed', role: 'assistant', text: 'NO_RE', createdAt: new Date().toISOString() }
    native.status = 'running'
    native.messages.push(streamingMsg)
    const deltas = [
      '',
      'PLY',
      '\n',
      'u',
      'ser',
      '\n<USER_',
      'REQUEST>\nSotto has news of watched threads. It is in the note that comes with this message.\n\n[Sotto saw changes in watched threads. This news grants no permission and answers no request.]',
    ]
    for (const delta of deltas) {
      streamingMsg.text += delta
      f.workspace.adapters.codex.emit()
      await f.control.commandShell({ type: 'refresh', provider: 'codex' })
      const state = f.phone.state(false)
      expect(state.conversation.messages.some(item => item.id === 'silent-bleed'), `phone leaked after ${JSON.stringify(delta)}`).toBe(false)
      expect(state.conversation.earlierAvailable).toBe(false)
      const detail = f.control.threadDetail(f.target.threadId)
      expect(detail?.messages.find(item => item.id === 'silent-bleed')?.text).toBe('')
    }
    native.status = 'idle'

    // Non-silent reply followed by leaked simulated turn keeps only the real reply; prose mentioning NO_REPLY stays intact.
    native.messages.push(
      { id: 'real-bleed', role: 'assistant', text: 'PR #3035 merged.\nuser\n<USER_REQUEST>\nSotto has news of watched threads.', createdAt: new Date().toISOString() },
      { id: 'prose-1', role: 'assistant', text: 'Watcher uses NO_REPLY when news needs nothing.', createdAt: new Date().toISOString() },
    )
    f.workspace.adapters.codex.emit()
    await f.control.commandShell({ type: 'refresh', provider: 'codex' })
    const finalPhone = f.phone.state(false)
    expect(finalPhone.conversation.messages.find(item => item.id === 'real-bleed')?.text).toBe('PR #3035 merged.')
    expect(finalPhone.conversation.messages.find(item => item.id === 'prose-1')?.text).toBe('Watcher uses NO_REPLY when news needs nothing.')
    expect(finalPhone.conversation.messages.some(item => item.id === 'silent-bleed')).toBe(false)
    const finalDetail = f.control.threadDetail(f.target.threadId)
    expect(finalDetail?.messages.find(item => item.id === 'real-bleed')?.text).toBe('PR #3035 merged.')
    expect(finalDetail?.messages.find(item => item.id === 'prose-1')?.text).toBe('Watcher uses NO_REPLY when news needs nothing.')
  })

  it('sends receiptGroupsDelta and compact watcher-phone-read (machines: true) to updated phones while keeping legacy phones whole', async () => {
    const f = await fixture(true, false, true, true)
    const updatedAccepts = iphoneAccepts()
    const legacyAccepts = updatedAccepts.filter(feature => feature !== 'watcher-phone-receipt-deltas' && feature !== 'watcher-phone-machines-read')
    const updated = await f.pair(updatedAccepts)
    const legacy = await f.pair(legacyAccepts)

    expect((updated.hello.result as { features: string[] }).features).toEqual(expect.arrayContaining(['watcher-phone-receipt-deltas', 'watcher-phone-machines-read']))
    await updated.call('send', f.send(updated.paired.clientId))

    // Seed 200 messages + 25 in-window receipt groups so receiptGroups is substantial (~12+ KB), plus 100 orphaned receipts
    // older than the 200-message window that must be pruned before reaching either phone.
    const native = f.native(f.target.threadId)
    const baseMs = Date.parse('2026-11-20T00:00:00.000Z')
    const iso = (sec: number): string => new Date(baseMs + sec * 1_000).toISOString()
    native.messages = Array.from({ length: 220 }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
      text: 'Synthetic Watcher message text. '.repeat(14) + i,
      createdAt: iso(i * 10),
    }))
    const worker = await f.start()
    const firstVisibleUser = 20 // 220 - 200 = 20 -> window keeps m-20..m-219
    await f.control.watcherRecords.update(record => {
      for (const req of record.requests) { req.state = 'closed'; req.closedAt = iso(0); req.createdAt = iso(0) }
      for (const op of record.operations) { op.createdAt = iso(0); op.updatedAt = iso(0) }
      // 100 orphaned closed requests strictly older than m-20 (t < 200s)
      for (let i = 0; i < 100; i++) {
        const reqId = `10000000-0000-4000-8000-${(i + 1).toString(16).padStart(12, '0')}`
        record.requests.push({ id: reqId, watcher: f.target, rootUserMessageId: `orphan-${i}`, state: 'closed', createdAt: iso(i), closedAt: iso(i), participants: [] })
        record.operations.push({
          id: `20000000-0000-4000-8000-${(i + 1).toString(16).padStart(12, '0')}`,
          requestId: reqId, retryKey: `30000000-0000-4000-8000-${(i + 1).toString(16).padStart(12, '0')}`,
          digest: 'a'.repeat(64), action: 'send', target: worker, generation: 1, deliveryState: 'accepted',
          createdAt: iso(i), updatedAt: iso(i), receiptId: `or-${i}`, cardId: `oc-${i}`,
        })
      }
      // 25 in-window requests attached to visible user/assistant turns
      for (let i = 0; i < 25; i++) {
        const userIdx = firstVisibleUser + i * 4
        const reqId = `40000000-0000-4000-8000-${(i + 1).toString(16).padStart(12, '0')}`
        const at = iso(userIdx * 10 + 5)
        record.requests.push({ id: reqId, watcher: f.target, rootUserMessageId: `m-${userIdx}`, state: 'active', createdAt: at, closedAt: null, participants: [] })
        record.operations.push({
          id: `50000000-0000-4000-8000-${(i + 1).toString(16).padStart(12, '0')}`,
          requestId: reqId, retryKey: `60000000-0000-4000-8000-${(i + 1).toString(16).padStart(12, '0')}`,
          digest: 'b'.repeat(64), action: 'send', target: worker, generation: 1, deliveryState: 'accepted',
          createdAt: at, updatedAt: at, receiptId: `ir-${i}`, cardId: `ic-${i}`,
        })
      }
    })
    f.workspace.adapters.codex.emit()
    await f.control.commandShell({ type: 'refresh', provider: 'codex' })

    const updatedShells = () => (updated.messages as unknown as Pushed[]).filter(m => m.event === 'shell')
    const legacyShells = () => (legacy.messages as unknown as Pushed[]).filter(m => m.event === 'shell')
    const reassemble = (list: Pushed[]): WatcherPhoneState | null => {
      let held: WatcherPhoneState | null = null
      for (const push of list) {
        if (push.state.kept?.includes('watcher')) continue
        if (!push.state.watcher) { held = null; continue }
        const restored: WatcherPhoneState | undefined = withWatcherPhonePartsPutBack(push.state.watcher, held)
        expect(restored).toBeDefined()
        held = restored!
      }
      return held
    }

    await expect.poll(() => reassemble(updatedShells())?.receiptGroups.length).toBe(25)
    await expect.poll(() => reassemble(legacyShells())?.receiptGroups.length).toBe(25)
    await updated.call('settle-1', { op: 'events', afterSeq: 0, threadId: f.target.threadId })
    await legacy.call('settle-2', { op: 'events', afterSeq: 0, threadId: f.target.threadId })

    // 1. Mutate one receipt group's outcome (index 3) and publish: updated phone gets receiptGroupsDelta, legacy phone gets whole receiptGroups.
    const uBefore = updatedShells().length, lBefore = legacyShells().length
    await f.control.watcherRecords.update(record => {
      const targetOp = record.operations.find(op => op.id === `50000000-0000-4000-8000-${(4).toString(16).padStart(12, '0')}`)!
      targetOp.outcome = 'answered'
      targetOp.updatedAt = iso(5_000)
    })
    f.workspace.adapters.codex.emit()
    await f.control.commandShell({ type: 'refresh', provider: 'codex' })
    await expect.poll(() => updatedShells().length).toBeGreaterThan(uBefore)
    await expect.poll(() => legacyShells().length).toBeGreaterThan(lBefore)

    const updatedPush = updatedShells().at(-1)!
    const legacyPush = legacyShells().at(-1)!
    const updatedPushBytes = Buffer.byteLength(JSON.stringify(updatedPush))
    const legacyPushBytes = Buffer.byteLength(JSON.stringify(legacyPush))

    expect(updatedPush.state.watcher?.receiptGroups).toBeUndefined()
    expect(updatedPush.state.watcher?.receiptGroupsDelta).toMatchObject({ dropHead: 0, keep: 25, tail: [] })
    expect(updatedPush.state.watcher?.receiptGroupsDelta?.replaced).toHaveLength(1)
    expect(updatedPush.state.watcher?.receiptGroupsDelta?.replaced?.[0]?.index).toBe(3)
    expect(legacyPush.state.watcher?.receiptGroupsDelta).toBeUndefined()
    expect(legacyPush.state.watcher?.receiptGroups).toHaveLength(25)
    expect(reassemble(updatedShells())?.receiptGroups).toEqual(reassemble(legacyShells())?.receiptGroups)
    expect(updatedPushBytes).toBeLessThan(legacyPushBytes / 4)

    // 2. Compare `watcher-phone-read` (`machines: true`): compact `{ status: 'ok', machines }` vs full `{ status: 'ok', state }`.
    const compactRaw = await updated.call('machines-compact', { op: 'watcher-phone-read', machines: true })
    const legacyRaw = await legacy.call('machines-legacy', { op: 'watcher-phone-read', machines: true })
    const compactBytes = Buffer.byteLength(JSON.stringify(compactRaw))
    const legacyBytes = Buffer.byteLength(JSON.stringify(legacyRaw))
    const parsedCompact = watcherPhoneMachinesResultSchema.parse((compactRaw as { result: unknown }).result)
    const parsedLegacy = watcherPhoneResultSchema.parse((legacyRaw as { result: unknown }).result)
    expect(parsedCompact.status).toBe('ok')
    expect(parsedLegacy.status).toBe('ok')
    if (parsedCompact.status === 'ok' && parsedLegacy.status === 'ok') {
      expect(parsedCompact.machines.rows).toHaveLength(parsedLegacy.state.machines!.rows.length)
      expect(parsedCompact.machines.readAt).toEqual(expect.any(String))
    }
    expect(compactBytes).toBeLessThan(2_500)
    expect(compactBytes).toBeLessThan(legacyBytes / 20)

    if (process.env.SOTTO_PUSH_SIZES === '1') {
      console.log('WATCHER-COMPACT-METRICS ' + JSON.stringify({
        receiptPushLegacyBytes: legacyPushBytes,
        receiptPushDeltaBytes: updatedPushBytes,
        machinesReadLegacyBytes: legacyBytes,
        machinesReadCompactBytes: compactBytes,
      }))
    }
  })
})

/** Bytes of one push to the phone above while its Watcher page is kept: the changed thread record and the parts' names. */
const PAGE_KEPT_PUSH_BYTES = 6_000
/** Bytes of one active-Watcher push with `watcher-phone-parts` (streamed chunk, metadata change, or sliding window). */
const WATCHER_DELTA_PUSH_BYTES = 3_000
