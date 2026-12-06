// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { WATCHER_RECORD_FILE } from '../../src/main/agents/watcherRecordFile'
import { desktopWindowClient } from '../../src/main/agents/hostService'
import { WatcherService } from '../../src/main/agents/watcher'
import { createWatcherRoomDesktop } from '../../src/main/agents/watcherRoomDesktop'
import { registerIpc } from '../../src/main/ipc/registerIpc'
import { WATCHER_PREPARE_STOP_ALL, WATCHER_STOP_ALL, applyWatcherRoomUpdate, type WatcherPrepareStopAllResult, type WatcherRoomHeld, type WatcherRoomState, type WatcherRoomUpdate,
  type WatcherStopAllResult } from '../../src/shared/watcherRoom'
import { createIpcHarness } from '../fixtures/ipcHarness'
import { WatcherPhoneService } from '../../src/main/agents/watcherPhone'
import { LocalHostService } from '../../src/main/agents/hostService'
import { PairedClients } from '../../src/main/agents/pairing'
import { startSocketServer } from '../../src/host/socketServer'
import { canonicalModelId } from '../../src/shared/modelCatalog'
import { rawPeer } from '../fixtures/rawHostPeer'
import { WatcherToolServer } from '../../src/main/agents/watcherTools'
import { HostConnectionError, HostRequestTimeoutError, HostRequestUnanswered, SocketHostService } from '../../src/main/agents/socketHostService'
import { DesktopHostRouter } from '../../src/main/hosts/desktopHostRouter'
import { emptyDesktopState } from '../../src/main/hosts/inactiveLocalHost'
import { DESKTOP_CLIENTS_FILE } from '../../src/shared/desktopClients'
import { watcherToolSchemas, type WatcherThreadTarget, type WatcherToolName, type WatcherToolOutput } from '../../src/shared/watcher'
import { watcherHostControlSchema, watcherHostProjectionSchema, type WatcherHostControl, type WatcherHostProjection } from '../../src/shared/watcherHost'
import type { HostOperation } from '../../src/shared/hostProtocol'
import { useSocketHostFixture } from '../fixtures/socketHostFixture'
import { workspaceFixture } from '../fixtures/workspaceFixture'
import { agentControlFixture } from '../fixtures/agentControlFixture'
import { startFixtureHeadlessHost } from '../fixtures/desktopHostStack'
import { holding } from '../fixtures/heldOwlFeatures'
import { codexFixture } from '../fixtures/codexFixture'
import { deferred, heldOperation } from '../fixtures/deferred'
import type { CodexAppServerHost } from '../../src/main/agents/providers/codex/codex'
import { storedFollowups } from '../fixtures/followupQueue'
import { initializeGitRepository } from '../fixtures/gitRepository'
import { markTurnActivity } from '../../src/main/agents/turnActivity'
import { HostFactsSource, hostMachineReport } from '../../src/main/agents/hostFacts'
import { MACHINE_START_SETTLES_MS } from '../../src/shared/hostFacts'
import { EMPTY_AGENT_HOST, lastUserMessageIdOf, type AgentState } from '../../src/shared/agents'
import { isResumeNoteText } from '../../src/shared/restartResume'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readProjectOrigins } from '../../src/main/agents/projectOrigins'
import { CheckQueue } from '../../src/main/agents/checkQueue'
import type { WorkerMachineSetting } from '../../src/shared/workerMachine'
import { BranchBundles } from '../../src/main/agents/branchBundles'
import { DesktopBranchMoves, foldersOfSnapshot } from '../../src/main/agents/branchMoves'
import { branchMoveWords } from '../../src/shared/branchMoves'
import { antigravityFixture } from '../fixtures/fakeAntigravityFixture'
import { FakeProviderHost } from '../fixtures/fakeProviderHost'
import { ManualScheduler } from '../fixtures/manualScheduler'

/** These tests run on the real clock: ordinary news waits as long as a question does (#1190's timing has unit tests). */
const SHORT_BATCH = { quietMs: 2_000, maxMs: 5_000 }

const remote = useSocketHostFixture()
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() } finally { vi.restoreAllMocks() } })

async function pairedDesktop(record = true, gate = true) {
  const pairing = await SocketHostService.pair(remote.url, remote.host.pairing.issuePairingCode().code, 'Synthetic desktop')
  if (record) await writeFile(join(remote.root, DESKTOP_CLIENTS_FILE), JSON.stringify([pairing.clientId]))
  const socket = new SocketHostService({ url: remote.url, token: pairing.token, watcherEnabled: gate })
  remote.clients.push(socket)
  const hello = await socket.connect()
  await socket.command({ type: 'connect', provider: 'codex' })
  const path = join(remote.root, 'worker-project'); await mkdir(path, { recursive: true })
  await socket.command({ type: 'create-project', provider: 'codex', title: 'Synthetic remote project', path, useExisting: true })
  return { socket, pairing, hello, project: socket.shell().host.projects.find(item => item.path === path)!,
    model: socket.shell().host.models.find(item => item.providerId === 'codex' && item.ready)! }
}
/**
 * `machines` runs the desktop and the paired host with the Owl answer for Work across machines on (ADR-0082): `true` for
 * that alone, or where this computer's new workers start (#1032) as well.
 */
/** A host whose version holds Work across machines, as stable did until November 17, 2026 (ADR-0072). */
const HOLDS_CROSS_MACHINE = holding('cross-machine-work')

async function master(native?: CodexAppServerHost, usage = false, machines?: boolean | { setting: () => WorkerMachineSetting }, owlFeatures?: ReturnType<typeof holding>, clock?: ManualScheduler) {
  const crossMachine = machines !== undefined && machines !== false, placing = typeof machines === 'object' ? machines : undefined
  const owl = usage || crossMachine
  if (native || owl || owlFeatures) { await remote.host.close(); remote.host = await startFixtureHeadlessHost({ dataDirectory: remote.root, port: 0, providers: { codex: native ?? remote.native },
    ...(owl ? { sottoVersion: '0.1.38-owl.20261013.1' } : {}), ...(owlFeatures ? { owlFeatures } : {}) }); remote.url = 'http://127.0.0.1:' + remote.host.descriptor!.port }
  const paired = await pairedDesktop()
  const workspace = await workspaceFixture(undefined, { history: false })
  const f = await agentControlFixture({ directory: workspace.root, host: workspace.host,
    credentialOptions: { mode: 'unavailable' }, control: { historyEnabled: () => false, watcherEnabled: true } })
  // This computer's facts are read as the desktop reads them, from this machine (#1031).
  const facts = new HostFactsSource({ sleep: async () => undefined })
  // A start from a thread's branch moves it as the desktop does (#1033), over this computer's sockets to its hosts.
  const moving: { watcher?: WatcherService } = {}
  const branchMoves = new DesktopBranchMoves({ bundles: new BranchBundles({ stagingDirectory: join(f.root, 'branch-moves'), recordsPath: join(f.root, 'branch-moves.json') }),
    folders: foldersOfSnapshot(() => f.control.watcherSnapshot()), host: id => moving.watcher?.branchMoveHost(id), hostName: id => moving.watcher?.machineName(id) ?? 'That machine' })
  const watcher = moving.watcher = new WatcherService({ ordinaryBatch: SHORT_BATCH, ...(clock ? { now: clock.now, schedule: clock.schedule } : {}), directory: f.root, host: workspace.host, control: f.control, historyEnabled: () => false,
    machineFacts: () => hostMachineReport(facts, () => ({ threads: f.control.watcherSnapshot().threads, ...f.control.watcherSendRecords() }), crossMachine), crossMachine,
    ...placing ? { workerMachine: placing.setting, projectOrigins: () => readProjectOrigins(f.control.shell().host.projects) } : {}, ...crossMachine ? { branchMoves, checks: new CheckQueue('This computer') } : {} })
  const tools = new WatcherToolServer(watcher, { machines: crossMachine }); workspace.host.useWatcherTools(tools)
  const router = new DesktopHostRouter(emptyDesktopState, { watcherEnabled: true })
  // As the desktop's own connection does, it carries the client ID the host knows this computer by.
  const connection = { hostId: paired.pairing.hostId, name: 'Synthetic remote', kind: 'remote' as const, service: paired.socket, clientId: paired.pairing.clientId,
    detail: (id: string) => paired.socket.readThreadDetail(id), preview: () => null }
  router.add(connection); watcher.useRemoteHosts(router.watcherHosts())
  cleanups.push(async () => { watcher.close(); await (watcher as unknown as { reconciling?: Promise<void> }).reconciling?.catch(() => undefined); router.dispose(); await tools.close(); f.control.dispose(); await f.control.closed(); await workspace.stop(); await workspace.remove() })
  await f.control.start(); await f.control.commandShell({ type: 'connect', provider: 'codex' }); await watcher.recover()
  const model = f.control.shell().host.models.find(item => item.providerId === 'codex')!
  expect(await watcher.open({ provider: 'codex', modelId: model.id })).toMatchObject({ status: 'ok' })
  const id = watcher.state().current!.target.threadId
  await f.control.commandShell({ type: 'manual-send', threadId: id, draftId: randomUUID(), text: 'Synthetic master request' })
  const requestId = watcher.state().requests.at(-1)!.id
  const start = () => ({ requestId, retryKey: randomUUID(), project: { hostId: paired.pairing.hostId, projectId: paired.project.id },
    modelId: paired.model.id, title: 'Synthetic remote worker', workingCopy: { kind: 'shared' as const }, firstPrompt: 'host_private_prompt_19cb',
    // The host's project is a Git project, so a start kept on its shared checkout says why (#2235).
    sharedReason: 'Synthetic reason the user gave for the shared checkout.' })
  const call = async <N extends WatcherToolName>(name: N, input: unknown): Promise<WatcherToolOutput<N>> => {
    const result = watcherToolSchemas[name].output.parse(await watcher.invoke(id, name, input)) as WatcherToolOutput<N>
    if ('receipt' in result && result.receipt) {
      const receipt = result.receipt
      await expect.poll(() => f.control.watcherRecords.copy().operations.find(item => item.id === receipt.operationId)).toMatchObject({ requestId: receipt.requestId, target: receipt.target })
    }
    if (name === 'start_thread' && result.status === 'ok' && 'target' in result) {
      const target = result.target
      await expect.poll(() => paired.socket.shell().host.threads.some(thread => thread.id === target.threadId)).toBe(true)
    }
    return result
  }
  return { ...f, ...paired, watcher, tools, router, connection, workspace, id, requestId, start, call }
}
/** Lets the paired desktop answer on the host, or stops it, as Settings > Hosts & phones does, and waits for the desktop to hear. */
async function allowAnswers(f: Awaited<ReturnType<typeof master>>, allowed: boolean) {
  const { adminToken } = JSON.parse(await readFile(join(remote.root, 'host-listener.json'), 'utf8')) as { adminToken: string }
  const response = await fetch(remote.url + '/v1/admin/' + (allowed ? 'allow-answers' : 'deny-answers'), { method: 'POST',
    headers: { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId: f.pairing.clientId }) })
  expect(response.status).toBe(200)
  await expect.poll(() => f.router.watcherHosts().hosts()[0]?.permissionCeiling).toBe(allowed ? 'full-access' : 'approval-required')
}

it('negotiates host-v1 features only for recorded desktops and never for stable desktop automation', async () => {
  const health = await (await fetch(remote.url + '/v1/health')).json() as { v: number; features: string[] }
  expect(health.v).toBe(1); expect(health.features).toContain('watcher-control'); expect(health.features).toContain('watcher-reads')
  const general = await pairedDesktop(false)
  expect(general.hello.features).not.toContain('watcher-control')
  expect(general.socket.supportsWatcherWorkSettled).toBe(false)
  // A recorded desktop learns the host reports the work counts work-settled news needs.
  const recorded = await pairedDesktop()
  expect(recorded.hello.features).toContain('watcher-work-settled'); expect(recorded.socket.supportsWatcherWorkSettled).toBe(true)
  const raw = general.socket as unknown as { call(op: HostOperation): Promise<unknown> }
  await expect(raw.call({ op: 'watcher-read', request: { master: { target: { hostId: randomUUID(), threadId: 'forged' }, projectId: 'forged', provider: 'codex', creationOperationId: randomUUID(), createdAt: new Date().toISOString() } } })).rejects.toMatchObject({ code: 'forbidden' })
  const stable = await pairedDesktop(true, false)
  expect(stable.socket.supportsWatcherControl).toBe(false); expect(stable.socket.supportsWatcherWorkSettled).toBe(false)
  await expect(stable.socket.watcherRead({ master: { target: { hostId: randomUUID(), threadId: 'master' }, projectId: 'master', provider: 'codex', creationOperationId: randomUUID(), createdAt: new Date().toISOString() } })).rejects.toMatchObject({ code: 'invalid_request' })
})

it.each([['muse', 'Muse', 'supportsWatcherMuse'], ['cursor', 'Cursor', 'supportsWatcherCursor']] as const)('reads and directs a paired host for a Watcher on %s only when the host lists its Watcher feature, and says to update one that does not', async (provider, label, feature) => {
  const f = await master()
  // Watcher on Muse or Cursor: its identity names that provider (ADR-0079, ADR-0128); this host is new enough to take it.
  await f.control.watcherRecords.update(record => { record.current!.provider = provider })
  expect(f.socket[feature]).toBe(true)
  expect(f.hello.features).toContain(`watcher-${provider}`)
  const project = { hostId: f.pairing.hostId, projectId: f.project.id }
  expect(await f.call('list_threads', { project })).toMatchObject({ status: 'ok' })
  // An older host does not know a Watcher on that provider, so it is asked nothing and Watcher is told to update it.
  vi.spyOn(f.socket, feature, 'get').mockReturnValue(false)
  const reads = vi.spyOn(f.socket, 'watcherRead'), controls = vi.spyOn(f.socket, 'watcherControl')
  for (const [name, input] of [['list_threads', { project }], ['start_thread', f.start()]] as const) {
    expect(await f.call(name, input)).toMatchObject({ status: 'refused', code: 'HOST_FEATURE_UNAVAILABLE', message: expect.stringMatching(new RegExp(`Update Sotto on this host before Watcher on ${label}`, 'u')) })
  }
  expect(reads).not.toHaveBeenCalled(); expect(controls).not.toHaveBeenCalled()
  // Its projects say so too, rather than offering control Watcher would be refused.
  const listed = await f.call('list_projects', {})
  if (listed.status !== 'ok') throw new Error('projects-refused')
  const remoteRows = listed.projects.filter(item => item.target.hostId === f.pairing.hostId)
  expect(remoteRows.length).toBeGreaterThan(0)
  expect(remoteRows.every(item => !item.controlAvailable && !item.readsAvailable)).toBe(true)
})

it('lists This computer and each paired machine with its facts and running threads; an older host reads unknown, a disconnected one not connected (#1031)', async () => {
  const f = await master()
  const family = ({ win32: 'windows', darwin: 'macos', linux: 'linux' } as Record<string, string>)[process.platform] ?? null
  const machines = async () => { const result = await f.call('list_machines', {}); if (result.status !== 'ok') throw new Error('list-refused'); return result.machines }
  expect(await machines()).toEqual([
    expect.objectContaining({ hostId: f.control.hostId(), name: 'This computer', thisComputer: true, connected: true, factsState: 'reported',
      facts: expect.objectContaining({ os: expect.objectContaining({ family }) }) }),
    expect.objectContaining({ hostId: f.pairing.hostId, name: 'Synthetic remote', thisComputer: false, connected: true, factsState: 'reported',
      facts: expect.objectContaining({ os: expect.objectContaining({ family }) }), runningThreads: 0 })])
  // Work across machines is off on both: no machine shows a live load or work placed but not started (#1311).
  for (const machine of await machines()) expect(Object.keys(machine)).not.toEqual(expect.arrayContaining(['load']))
  // A start on the paired machine is in flight there, and its thread runs there.
  const started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start-refused')
  // The owning host's reply can arrive before the desktop's copy of the thread shows its first turn. A reconcile in
  // that gap reads a created thread with no turn and no message yet: the start is still in flight, not finished.
  // The router reads the host's state through its view, and some readers through its shell, so both stand in for it.
  const behindOf = (read: () => AgentState) => (): AgentState => {
    const state = read()
    return { ...state, host: { ...state.host, threads: state.host.threads.map(thread => {
      if (thread.id !== started.target.threadId) return thread
      const created = { ...thread }; delete created.lastTurn
      return { ...created, status: 'idle' as const, messages: [], ...thread.summary ? { summary: { ...thread.summary, messageCount: 0 } } : {} }
    }) } }
  }
  // Read the originals before spying: a spy is installed before its implementation's arguments are evaluated.
  const shell = behindOf(f.socket.shell.bind(f.socket)), view = behindOf(f.socket.view.bind(f.socket))
  const behind = [vi.spyOn(f.socket, 'shell').mockImplementation(shell), vi.spyOn(f.socket, 'view').mockImplementation(view)]
  await (f.watcher as unknown as { reconcileRemote(hostId: string): Promise<void> }).reconcileRemote(f.pairing.hostId)
  expect(f.watcher.startsInFlight()).toBe(1)
  for (const spy of behind) spy.mockRestore()
  await expect.poll(async () => (await machines())[1]).toMatchObject({ runningThreads: 1 })
  // No machine says anything of the Threads in flight limit, which is gone (#1183).
  for (const machine of await machines()) expect(Object.keys(machine)).not.toEqual(expect.arrayContaining(['inFlight']))
  // An older host does not list host-facts: it reads unknown, and nothing is asked of it.
  const socket = f.socket as unknown as { features: readonly string[] }, features = socket.features
  socket.features = features.filter(feature => feature !== 'host-facts')
  const asked = vi.spyOn(f.socket, 'hostFacts')
  expect((await machines())[1]).toMatchObject({ connected: true, factsState: 'unknown', facts: null, runningThreads: null,
    note: expect.stringContaining('Update Sotto on it') })
  expect(asked).not.toHaveBeenCalled()
  socket.features = features
  // A connection that drops while its facts are read reads not connected, not as the facts it sent before dropping.
  asked.mockImplementationOnce(async () => {
    const report = await SocketHostService.prototype.hostFacts.call(f.socket)
    Object.assign(f.connection, { available: () => false })
    return report
  })
  expect((await machines())[1]).toMatchObject({ connected: false, factsState: 'not-connected', facts: null, runningThreads: null })
  expect(asked).toHaveBeenCalledTimes(1)
  // A host that is not connected says so rather than reading its last facts as current, and is not asked.
  expect((await machines())[1]).toMatchObject({ connected: false, factsState: 'not-connected', facts: null, runningThreads: null })
  expect(asked).toHaveBeenCalledTimes(1)
})

it('shows each machine’s live load and work placed but not started with Work across machines on, and unknown where a host sends none (#1311)', async () => {
  const f = await master(undefined, false, true)
  const machines = async () => { const result = await f.call('list_machines', {}); if (result.status !== 'ok') throw new Error('list-refused'); return result.machines }
  const listed = await machines()
  expect(listed).toEqual([
    expect.objectContaining({ thisComputer: true, factsState: 'reported', load: expect.objectContaining({ windowMs: expect.any(Number) }), placedNotStarted: 0,
      memoryState: expect.stringMatching(/^(short|enough|unknown)$/u), cpuState: expect.stringMatching(/^(busy|not-busy|unknown)$/u) }),
    expect.objectContaining({ hostId: f.pairing.hostId, factsState: 'reported', runningThreads: 0, load: expect.objectContaining({ windowMs: expect.any(Number) }), placedNotStarted: 0 })])
  // A start admitted for the paired machine counts there before the host has it: the desktop adds its own reservation.
  const gate = deferred(), control = f.socket.watcherControl!.bind(f.socket)
  let held = 0
  const holding = vi.spyOn(f.socket, 'watcherControl').mockImplementation(async (...args) => { held += 1; await gate.promise; return control(...args) })
  const starting = f.call('start_thread', f.start())
  await vi.waitFor(() => expect(held).toBe(1))
  expect((await f.socket.hostFacts()).placedNotStarted).toBe(0)
  expect((await machines())[1]).toMatchObject({ placedNotStarted: 1 })
  gate.resolve()
  const started = await starting
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start-refused')
  holding.mockRestore()
  // Once the host holds it, it is counted once, by the host or as running there, and never twice.
  for (let index = 0; index < 5; index++) expect((await machines())[1]!.placedNotStarted).toBeLessThanOrEqual(1)
  await expect.poll(async () => (await machines())[1]).toMatchObject({ placedNotStarted: 0 })
  // A delegated start this desktop asked the host for, not yet settled, counts there too (#1316 review): before the host is
  // asked and after it answers, as Watcher's own reservations do.
  f.watcher.useDelegationStarts(hostId => hostId === f.pairing.hostId ? ['synthetic-remote-delegation'] : [])
  expect((await machines())[1]).toMatchObject({ placedNotStarted: 1 })
  f.watcher.useDelegationStarts(() => [])
  // A host whose own answer has the feature off sends its facts alone, as it did before: its load reads unknown.
  const report = await f.socket.hostFacts()
  vi.spyOn(f.socket, 'hostFacts').mockResolvedValue({ facts: report.facts, runningThreads: report.runningThreads })
  expect((await machines())[1]).toMatchObject({ factsState: 'reported', load: null, placedNotStarted: null, memoryState: 'unknown', cpuState: 'unknown' })
  // An older host does not list host-facts: its load reads unknown with its facts.
  const socket = f.socket as unknown as { features: readonly string[] }
  socket.features = socket.features.filter(feature => feature !== 'host-facts')
  expect((await machines())[1]).toMatchObject({ factsState: 'unknown', load: null, placedNotStarted: null, memoryState: 'unknown', cpuState: 'unknown' })
  // The tool Watcher is offered says so too.
  expect(f.tools.definitions.find(tool => tool.name === 'list_machines')!.description).toContain('how busy its CPU and memory are now')
})

it('reads a paired machine’s starts on their way before asking it, so a start counted by neither cannot slip between (#1311)', async () => {
  const f = await master(undefined, false, true)
  const machines = async () => { const result = await f.call('list_machines', {}); if (result.status !== 'ok') throw new Error('list-refused'); return result.machines }
  const gate = deferred(), control = f.socket.watcherControl!.bind(f.socket)
  let held = 0
  vi.spyOn(f.socket, 'watcherControl').mockImplementation(async (...args) => { held += 1; await gate.promise; return control(...args) })
  const starting = f.call('start_thread', f.start())
  await vi.waitFor(() => expect(held).toBe(1))
  // The host answers before the start reaches it, and the start goes through before the desktop reads the answer.
  const facts = f.socket.hostFacts.bind(f.socket)
  vi.spyOn(f.socket, 'hostFacts').mockImplementationOnce(async () => {
    const answer = await facts()
    gate.resolve(); expect(await starting).toMatchObject({ status: 'ok' })
    return answer
  })
  const [, machine] = await machines()
  // The answer saw neither the thread nor its turn, so the start counts as placed rather than nowhere.
  expect(machine).toMatchObject({ runningThreads: 0, placedNotStarted: 1 })
})

it('counts a start admitted for a paired machine while that machine was being asked for its count (#1311)', async () => {
  const f = await master(undefined, false, true)
  const machines = async () => { const result = await f.call('list_machines', {}); if (result.status !== 'ok') throw new Error('list-refused'); return result.machines }
  const gate = deferred(), control = f.socket.watcherControl!.bind(f.socket)
  let held = 0
  vi.spyOn(f.socket, 'watcherControl').mockImplementation(async (...args) => { held += 1; await gate.promise; return control(...args) })
  // While the host samples its load, Watcher admits a start there that is held before it is sent.
  let starting: Promise<unknown> | undefined
  const facts = f.socket.hostFacts.bind(f.socket)
  vi.spyOn(f.socket, 'hostFacts').mockImplementationOnce(async () => {
    starting = f.call('start_thread', f.start())
    await vi.waitFor(() => expect(held).toBe(1))
    return facts()
  })
  const [, machine] = await machines()
  // The answer was taken before the host had it, and the desktop read none before asking: it still counts once.
  expect(machine).toMatchObject({ runningThreads: 0, placedNotStarted: 1 })
  gate.resolve()
  expect(await starting).toMatchObject({ status: 'ok' })
})

it.each([
  ['timed out', true],
  ['lost its connection', false],
] as const)('counts a paired start whose request %s as placed only while the host may still start it (#1311)', async (_how, timedOut) => {
  const f = await master(undefined, false, true)
  const machines = async () => { const result = await f.call('list_machines', {}); if (result.status !== 'ok') throw new Error('list-refused'); return result.machines }
  // Receipts cannot be read, so the start stays unconfirmed.
  const reads = vi.spyOn(f.socket, 'watcherRead').mockRejectedValue(new Error('lost-projection'))
  vi.spyOn(f.socket, 'watcherControl').mockRejectedValue(timedOut
    ? new HostRequestTimeoutError('The host did not answer in time. Try refreshing.')
    : new HostConnectionError('The host connection closed. Connect again to refresh.', 'disconnected'))
  const started = await f.call('start_thread', f.start())
  expect(started).toMatchObject({ status: 'refused', code: 'DELIVERY_UNCERTAIN' })
  if (!('receipt' in started) || !started.receipt) throw new Error('no-receipt')
  const operationId = started.receipt.operationId
  expect(f.control.watcherRecords.view().operations.find(item => item.id === operationId)?.deliveryState).toBe('uncertain')
  // A request that timed out is still alive on the host, which may start it later; a closed connection fenced it.
  expect((await machines())[1]).toMatchObject({ placedNotStarted: timedOut ? 1 : 0 })
  // Once its receipt is read, the start is resolved and stops counting.
  reads.mockRestore()
  await expect.poll(async () => {
    await (f.watcher as unknown as { reconcileRemote: (hostId: string) => Promise<void> }).reconcileRemote(f.pairing.hostId).catch(() => undefined)
    return f.control.watcherRecords.view().operations.find(item => item.id === operationId)?.deliveryState
  }).toBe('failed')
  expect((await machines())[1]).toMatchObject({ placedNotStarted: 0 })
})

it('leaves a timed-out paired start to the host once the host’s own receipt shows it holds it, even as uncertain (#1311)', async () => {
  const f = await master(undefined, false, true)
  const machines = async () => { const result = await f.call('list_machines', {}); if (result.status !== 'ok') throw new Error('list-refused'); return result.machines }
  // The start's operation, once its answer names it.
  const own: { operationId?: string } = {}
  // Until the host answers, nothing of the start can be read back.
  let readable = false
  const read = f.socket.watcherRead.bind(f.socket)
  vi.spyOn(f.socket, 'watcherRead').mockImplementation(async (request, ...rest) => {
    if (!readable) throw new Error('lost-projection')
    // The host holds the start, and its own receipt says the start's delivery is uncertain there.
    const answer = await read(request, ...rest) as { operations?: { id: string; deliveryState: string }[]; receipt?: { operationId: string; deliveryState: string } }
    return { ...answer, ...answer.operations ? { operations: answer.operations.map(item => item.id === own.operationId ? { ...item, deliveryState: 'uncertain' } : item) } : {},
      ...answer.receipt?.operationId === own.operationId ? { receipt: { ...answer.receipt, deliveryState: 'uncertain' } } : {} }
  })
  const control = f.socket.watcherControl.bind(f.socket)
  vi.spyOn(f.socket, 'watcherControl').mockImplementationOnce(async (...args) => {
    await control(...args)
    throw new HostRequestTimeoutError('The host did not answer in time. Try refreshing.')
  })
  const started = await f.call('start_thread', f.start())
  expect(started).toMatchObject({ status: 'refused', code: 'DELIVERY_UNCERTAIN' })
  if (!('receipt' in started) || !started.receipt) throw new Error('no-receipt')
  own.operationId = started.receipt.operationId
  expect((await machines())[1]).toMatchObject({ placedNotStarted: 1 })
  readable = true
  await expect.poll(async () => {
    await (f.watcher as unknown as { reconcileRemote: (hostId: string) => Promise<void> }).reconcileRemote(f.pairing.hostId).catch(() => undefined)
    return (await machines())[1]!.placedNotStarted
  }).toBe(0)
  expect(f.control.watcherRecords.view().operations.find(item => item.id === own.operationId)?.deliveryState).toBe('uncertain')
})

it('starts, reads positions, sends, stops and settles through the owning host without selecting it', async () => {
  const f = await master(), selected = f.router.shell().activeThreadId, input = f.start()
  expect(f.router.watcherHosts().hosts()).toEqual([expect.objectContaining({ hostId: f.pairing.hostId, workSettled: true })])
  // The host answers as host protocol version 1 has it, with the old limit's numbers, so an older desktop still reads
  // it. This desktop takes them off, and the owning host sends no working threads warning of its own (#1183).
  const raw = vi.spyOn(f.socket as unknown as { call(request: { op: string }): Promise<unknown> }, 'call')
  const first = await f.call('start_thread', input)
  const wire = await raw.mock.results[raw.mock.calls.findIndex(([request]) => request.op === 'watcher-control')]!.value as { limits: Record<string, unknown> }
  raw.mockRestore()
  expect(wire.limits).toMatchObject({ inFlight: 0, inFlightLimit: 8, promptCount: 1 })
  expect(wire).not.toHaveProperty('warning')
  expect(first).toMatchObject({ status: 'ok', limits: { promptCount: 1, promptLimit: 4 } })
  expect(first).not.toHaveProperty('warning')
  if (first.status === 'ok') expect(first.limits).toEqual({ promptCount: 1, promptLimit: 4 })
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start-refused')
  expect(await f.call('start_thread', input)).toMatchObject({ receipt: { operationId: first.receipt.operationId } })
  const read = await f.call('read_thread', { target: first.target })
  expect(read).toMatchObject({ status: 'ok', messages: [{ text: input.firstPrompt, position: 0 }] })
  if (read.status !== 'ok' || !('historyEpoch' in read)) throw new Error('read-refused')
  expect(await f.call('read_thread', { target: first.target, position: { historyEpoch: 'wrong-epoch', afterPosition: -1 } })).toMatchObject({ code: 'HISTORY_RESET' })
  remote.native.event({ type: 'ready', threadId: (await remote.native.snapshot()).threads.find(item => item.title === input.title)!.id, text: 'Synthetic completion' })
  await f.socket.command({ type: 'refresh', provider: 'codex' })
  await vi.waitFor(() => expect(f.socket.shell().host.threads.find(item => item.id === first.target.threadId)?.status).toBe('idle'))
  const second = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, text: 'Synthetic second prompt', delivery: 'now' })
  expect(second).toMatchObject({ status: 'ok', limits: { promptCount: 2 } })
  expect(await f.call('stop_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target })).toMatchObject({ status: 'ok', stopRequested: true })
  await vi.waitFor(() => expect(f.socket.shell().host.threads.find(item => item.id === first.target.threadId)?.status).toBe('idle'))
  // Watcher's own stop leaves the paired thread Watcher's: its next send goes at once (Zach, November 29, 2026).
  const afterStop = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, text: 'Synthetic prompt after the stop', delivery: 'now' })
  expect(afterStop, JSON.stringify(afterStop)).toMatchObject({ status: 'ok', limits: { promptCount: 3 } })
  remote.native.event({ type: 'ready', threadId: (await remote.native.snapshot()).threads.find(item => item.title === input.title)!.id, text: 'Synthetic completion after the stop' })
  await f.socket.command({ type: 'refresh', provider: 'codex' })
  await vi.waitFor(() => expect(f.socket.shell().host.threads.find(item => item.id === first.target.threadId)?.status).toBe('idle'))
  // The master ends the watch on a settled thread at its next look for settled threads, about a second after an update
  // (ADR-0073, October 28, 2026). This test revives that watch's stale generation below, so the look is held from before the
  // settle: a run that took more than a second there found the watch gone (#2473).
  vi.spyOn(f.watcher as unknown as { endSettledWatches(): Promise<void> }, 'endSettledWatches').mockResolvedValue(undefined)
  const settled = await f.call('settle_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target })
  expect(settled.status, settled.status === 'refused' ? settled.code : undefined).toBe('ok')
  const afterSettlement = { requestId: f.requestId, retryKey: randomUUID(), target: first.target, text: 'Synthetic settled refusal', delivery: 'now' }
  expect(await f.call('send_to_thread', afterSettlement)).toMatchObject({ code: 'REQUEST_NOT_ACTIVE' })
  // A stale master projection must not revive participation on the owning host. The host's background reconcile
  // would correct the stale record before the send reads it, so it is held back and drained first: the refusal
  // asserted below must come from the owning host.
  vi.spyOn(f.watcher as unknown as { scheduleRemote: () => void }, 'scheduleRemote').mockImplementation(() => undefined)
  const background = f.watcher as unknown as { remoteTimer?: unknown; remoteFlushing: boolean; reconciling?: Promise<void> }
  await expect.poll(() => !background.remoteTimer && !background.remoteFlushing && !background.reconciling).toBe(true)
  // Standing sends now refresh owning fences at admission too. Hold that read so this still exercises the writer.
  vi.spyOn(f.watcher as unknown as { reconcileRemote(): Promise<void> }, 'reconcileRemote').mockResolvedValue(undefined)
  await f.control.watcherRecords.update(record => {
    const request = record.requests.find(item => item.id === f.requestId)!
    request.state = 'active'; request.closedAt = null
    const participant = request.participants[0]!
    participant.state = 'participating'; delete participant.automationStopped
    // Revive the stale assignment generation as well, so the master's new guard cannot hide the owner's refusal.
    participant.generation = record.watches!.find(watch => watch.target.threadId === first.target.threadId)!.generation
  })
  const writes = vi.spyOn(f.socket, 'watcherControl')
  expect(await f.call('send_to_thread', afterSettlement)).toMatchObject({ code: 'REQUEST_NOT_ACTIVE' })
  expect(writes).toHaveBeenCalledOnce()
  expect(f.router.shell().activeThreadId).toBe(selected)
  // The host's saved state, Watcher's record in its own file and the rest in agents.json, keeps the origin and no prompt.
  const record = await readFile(join(remote.root, 'agents.json'), 'utf8') + await readFile(join(remote.root, WATCHER_RECORD_FILE), 'utf8')
  expect(record).not.toContain(input.firstPrompt); expect(record).toContain('remoteOrigin')
})

it('talks only to parent threads on a paired host, and the host that owns them holds an older desktop to it too (#1217)', async () => {
  const f = await master(), parent = await f.call('start_thread', f.start())
  if (parent.status !== 'ok' || !('target' in parent)) throw new Error('start-refused')
  // A thread the user made on the host, which the host then links to the parent as delegation does: only it holds the link for sure.
  const child = { hostId: f.pairing.hostId, threadId: randomUUID() }
  await f.socket.command({ type: 'create-thread', threadId: child.threadId, projectId: f.project.id, modelId: f.model.id, title: 'Synthetic delegated worker',
    runtimeMode: 'approval-required', workingCopy: 'shared' })
  const host = remote.host.service as unknown as { control: { dependencies: { host: { setDelegatedBy(threadId: string, delegatingThreadId: string): Promise<void> } } } }
  await host.control.dependencies.host.setDelegatedBy(child.threadId, parent.target.threadId)
  await expect.poll(() => f.router.watcherHosts().snapshot(f.pairing.hostId)?.threads.find(item => item.id === child.threadId)?.delegatedBy).toBe(parent.target.threadId)
  const writes = vi.spyOn(f.socket, 'watcherControl')
  const send = () => ({ requestId: f.requestId, retryKey: randomUUID(), target: child, text: 'Synthetic brief for the child', delivery: 'now' })
  // This desktop reads the link in the host's threads and refuses before the wire, naming the thread to direct.
  expect(await f.call('send_to_thread', send())).toMatchObject({ status: 'refused', code: 'RESERVED_THREAD',
    message: expect.stringContaining(`Direct that thread instead: “Synthetic remote worker”, threadId ${parent.target.threadId}, hostId ${f.pairing.hostId}.`) })
  expect(await f.call('stop_thread', { requestId: f.requestId, retryKey: randomUUID(), target: child })).toMatchObject({ code: 'RESERVED_THREAD' })
  expect(await f.watcher.watchThread({ target: child })).toMatchObject({ status: 'refused', code: 'RESERVED_THREAD' })
  expect(writes).not.toHaveBeenCalled()
  // The roster marks it, from this computer's own read of the host's threads.
  const roster = await f.call('list_threads', {})
  if (roster.status !== 'ok') throw new Error('roster-refused')
  expect(roster.rows.find(row => row.target.threadId === child.threadId)).toMatchObject({ delegatedBy: { hostId: f.pairing.hostId, threadId: parent.target.threadId, title: 'Synthetic remote worker' } })
  expect(roster.rows.find(row => row.target.threadId === parent.target.threadId)).not.toHaveProperty('delegatedBy')
  // An older desktop asks nothing of the link: the owning host refuses its send in the same words, before anything goes,
  // and does not take its Watch.
  vi.spyOn(f.watcher as unknown as { checkTargetNotDelegated(): void }, 'checkTargetNotDelegated').mockImplementation(() => undefined)
  vi.spyOn(f.watcher as unknown as { checkNotDelegated(): void }, 'checkNotDelegated').mockImplementation(() => undefined)
  expect(await f.call('send_to_thread', send())).toMatchObject({ status: 'refused', code: 'RESERVED_THREAD', message: expect.stringContaining(parent.target.threadId) })
  expect(writes).toHaveBeenCalledOnce()
  // Refusal rolls back the provisional watch created for the refused remote send, and the host refuses Watch too.
  expect(f.watcher.state().standingWatches?.some(watch => watch.target.threadId === child.threadId)).toBe(false)
  expect(await f.watcher.watchThread({ target: child })).toMatchObject({ status: 'refused', code: 'REQUEST_NOT_ACTIVE' })
  vi.restoreAllMocks()
  // If an older build left a watch on the delegated child, Watcher's next look lets that watch go quietly; the parent's stays.
  await f.control.watcherRecords.update(record => {
    ;(record.watches ??= []).push({ id: randomUUID(), target: child, createdAt: new Date().toISOString(), generation: 0, lastUserMessageId: null, pausedByUserMessageId: null })
  })
  ;(f.watcher as unknown as { publish(): void }).publish()
  await expect.poll(() => f.watcher.state().standingWatches?.some(watch => watch.target.threadId === child.threadId), { timeout: 15_000 }).toBe(false)
  expect(f.watcher.state().standingWatches?.some(watch => watch.target.threadId === parent.target.threadId)).toBe(true)
  // A host thread this desktop asked for names this desktop's thread under the client ID the host knows it by; one another
  // desktop asked for names that desktop's thread, whatever its ID, and the refusal names no machine for it.
  const relayed = async (client: string) => {
    const threadId = randomUUID()
    await f.socket.command({ type: 'create-thread', threadId, projectId: f.project.id, modelId: f.model.id, title: 'Synthetic relayed worker',
      runtimeMode: 'approval-required', workingCopy: 'shared' })
    await host.control.dependencies.host.setDelegatedBy(threadId, `relay:${client}:${f.id}`)
    await expect.poll(() => f.router.watcherHosts().snapshot(f.pairing.hostId)?.threads.find(item => item.id === threadId)?.delegatedBy).toBe(`relay:${client}:${f.id}`)
    return { hostId: f.pairing.hostId, threadId }
  }
  const ours = await relayed(f.pairing.clientId), theirs = await relayed('another-desktop')
  const localHost = f.control.hostId()!, watcherTitle = f.control.watcherSnapshot().threads.find(item => item.id === f.id)!.title
  expect(await f.call('stop_thread', { requestId: f.requestId, retryKey: randomUUID(), target: ours })).toMatchObject({ code: 'RESERVED_THREAD',
    message: expect.stringContaining(`“${watcherTitle}”, threadId ${f.id}, hostId ${localHost}.`) })
  expect(await f.call('stop_thread', { requestId: f.requestId, retryKey: randomUUID(), target: theirs })).toMatchObject({ code: 'RESERVED_THREAD',
    message: expect.stringContaining(`Direct that thread instead: threadId ${f.id}, on another computer.`) })
  const marked = await f.call('list_threads', {})
  if (marked.status !== 'ok') throw new Error('roster-refused')
  expect(marked.rows.find(row => row.target.threadId === ours.threadId)).toMatchObject({ delegatedBy: { hostId: localHost, threadId: f.id, title: watcherTitle } })
  expect(marked.rows.find(row => row.target.threadId === theirs.threadId)).toMatchObject({ delegatedBy: { threadId: f.id } })
  expect(marked.rows.find(row => row.target.threadId === theirs.threadId)?.delegatedBy).not.toHaveProperty('hostId')
})

it('lets go of a request’s participation on a paired host’s delegated thread once that host is attached after recovery (#1217)', async () => {
  const f = await master(), parent = await f.call('start_thread', f.start())
  if (parent.status !== 'ok' || !('target' in parent)) throw new Error('start-refused')
  const child = { hostId: f.pairing.hostId, threadId: randomUUID() }
  await f.socket.command({ type: 'create-thread', threadId: child.threadId, projectId: f.project.id, modelId: f.model.id, title: 'Synthetic delegated worker',
    runtimeMode: 'approval-required', workingCopy: 'shared' })
  const host = remote.host.service as unknown as { control: { dependencies: { host: { setDelegatedBy(threadId: string, delegatingThreadId: string): Promise<void> } } } }
  await host.control.dependencies.host.setDelegatedBy(child.threadId, parent.target.threadId)
  await expect.poll(() => f.router.watcherHosts().snapshot(f.pairing.hostId)?.threads.find(item => item.id === child.threadId)?.delegatedBy).toBe(parent.target.threadId)
  // What an older build left: the thread taking part in the user's still active request, watched for it alone.
  await f.control.watcherRecords.update(record => {
    const request = record.requests.find(item => item.id === f.requestId)!
    request.state = 'active'; request.closedAt = null
    request.participants.push({ requestId: f.requestId, target: child, startedBy: 'user', generation: 0, state: 'participating', promptCount: 0, lastUserMessageId: null })
  })
  const participation = () => f.control.watcherRecords.copy().requests.find(item => item.id === f.requestId)!.participants.find(item => item.target.threadId === child.threadId)!
  // Sotto starts again: Watcher recovers before its hosts are attached, so it cannot read that thread yet.
  f.watcher.close()
  const later = new WatcherService({ directory: f.root, host: f.workspace.host, control: f.control, historyEnabled: () => false })
  cleanups.push(async () => { later.close() })
  await later.recover()
  expect(participation()).not.toHaveProperty('automationStopped')
  // Once the host is attached and its threads are listed, the participation goes quietly, and the thread is not watched.
  later.useRemoteHosts(f.router.watcherHosts())
  await expect.poll(() => participation().automationStopped, { timeout: 15_000 }).toBe(true)
  expect(later.watches(child)).toBe(false)
  expect(later.watches(parent.target)).toBe(true)
})

it('settles several idle threads on a paired host under one request while Watcher works (#1254)', async () => {
  const f = await master(), targets: { hostId: string, threadId: string }[] = []
  for (let index = 0; index < 3; index++) {
    const threadId = randomUUID()
    expect((await f.socket.command({ type: 'create-thread', threadId, projectId: f.project.id, modelId: f.model.id,
      title: `Synthetic idle remote review ${index}`, runtimeMode: 'approval-required', workingCopy: 'shared' })).error).toBeNull()
    await expect.poll(() => f.socket.shell().host.threads.some(thread => thread.id === threadId)).toBe(true)
    targets.push({ hostId: f.pairing.hostId, threadId })
  }
  for (const target of targets) {
    const settled = await f.call('settle_thread', { requestId: f.requestId, retryKey: randomUUID(), target })
    expect(settled, JSON.stringify(settled)).toMatchObject({ status: 'ok' })
  }
  expect(f.watcher.state().requests.find(item => item.id === f.requestId)).toMatchObject({ state: 'active' })
})

it('keeps a closed paired copy stopped when a settle the master sent before its Stop arrives after it (#1254)', async () => {
  const f = await master(), targets: { hostId: string, threadId: string }[] = []
  for (let index = 0; index < 2; index++) {
    const threadId = randomUUID()
    expect((await f.socket.command({ type: 'create-thread', threadId, projectId: f.project.id, modelId: f.model.id,
      title: `Synthetic idle remote review ${index}`, runtimeMode: 'approval-required', workingCopy: 'shared' })).error).toBeNull()
    await expect.poll(() => f.socket.shell().host.threads.some(thread => thread.id === threadId)).toBe(true)
    targets.push({ hostId: f.pairing.hostId, threadId })
  }
  const owner = (remote.host.service as unknown as { options: { watcher: WatcherService } }).options.watcher
  const copy = () => owner.state().requests.find(item => item.id === f.requestId)
  expect(await f.call('settle_thread', { requestId: f.requestId, retryKey: randomUUID(), target: targets[0] })).toMatchObject({ status: 'ok' })
  await expect.poll(() => copy()?.state).toBe('closed')
  // The master reads an unconfirmed operation back on its next reconcile pass, 250 ms after it is left so. On a slow
  // machine that pass came before the Stop below: the owning host, with no record of the held settle, fenced its ID, and
  // the settle was refused as unrecorded, which is the other order and its own case. The pass is held here so the Stop
  // comes first, as this test names; the Stop's own reconcile runs at once and is not held.
  const passes = f.watcher as unknown as { remoteTimer?: unknown; remoteFlushing: boolean; armRemote(): void }
  await vi.waitFor(() => { expect(passes.remoteTimer).toBeUndefined(); expect(passes.remoteFlushing).toBe(false) })
  vi.spyOn(passes, 'armRemote').mockImplementation(() => undefined)
  // The second settle leaves the master but is held on the way, so the owning host has not seen it.
  let held: WatcherHostControl | undefined
  vi.spyOn(f.socket, 'watcherControl').mockImplementation(async packet => { held = packet; throw new Error('held-in-transit') })
  expect(await f.call('settle_thread', { requestId: f.requestId, retryKey: randomUUID(), target: targets[1] })).toMatchObject({ status: 'refused' })
  expect(held).toBeDefined()
  // It arrives just after the owning host hears the Stop, before that read asks after it.
  const stops = owner as unknown as { stopRemoteRequests(...args: unknown[]): Promise<void> }, stop = stops.stopRemoteRequests.bind(owner)
  let late: unknown
  vi.spyOn(stops, 'stopRemoteRequests').mockImplementation(async (...args) => {
    await stop(...args)
    late ??= await owner.admitRemote(held!, f.pairing.clientId, () => undefined)
  })
  expect((await f.control.commandShell({ type: 'interrupt', threadId: f.id })).error).toBeNull()
  expect(f.watcher.state().requests.find(item => item.id === f.requestId)?.state).toBe('stopped')
  await expect.poll(() => late).toBeDefined()
  expect(late).toMatchObject({ status: 'refused', code: 'REQUEST_NOT_ACTIVE' })
  expect(copy()?.state).toBe('stopped')
  expect(copy()?.participants.find(item => item.target.threadId === targets[1]!.threadId)).toBeUndefined()
})

it('holds a lost acknowledgement through disconnection and reconciles without another send', async () => {
  const f = await master(), input = f.start()
  const original = f.socket.watcherControl.bind(f.socket)
  const reads = vi.spyOn(f.socket, 'watcherRead').mockRejectedValue(new Error('lost-projection'))
  let admitted: WatcherHostControl | undefined
  vi.spyOn(f.socket, 'watcherControl').mockImplementation(async packet => { admitted = packet; await original(packet); throw new Error('lost-ack') })
  expect(await f.call('start_thread', input)).toMatchObject({ status: 'refused', code: 'DELIVERY_UNCERTAIN' })
  f.router.setReconnecting(f.pairing.hostId, true)
  expect(f.watcher.startsInFlight()).toBe(1)
  expect(await f.call('start_thread', input)).toMatchObject({ receipt: { operationId: admitted!.operation.id } })
  const retry = await original(admitted!) as { receipt: { operationId: string } }
  expect(retry.receipt.operationId).toBe(admitted!.operation.id)
  reads.mockRestore()
  f.router.setReconnecting(f.pairing.hostId, false)
  expect(await f.call('read_operation', { operationId: admitted!.operation.id })).toMatchObject({ receipt: { deliveryState: 'accepted' } })
  expect(remote.host.service.state().host.threads.filter(item => item.title === input.title)).toHaveLength(1)
})

it('counts paired Watcher writes once in the owning Owl archive and keeps user sends under their selected model', async () => {
  const native = await codexFixture(undefined, false, 10_000); cleanups.push(native.cleanup)
  await native.script({ models: [
    { id: 'first', model: 'fixture-model', displayName: 'First model', isDefault: true, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
    { id: 'later', model: 'later-model', displayName: 'Later model', isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
  ] })
  const f = await master(native.adapter, true), input = f.start()
  expect(f.hello.features).toContain('usage-dashboard')
  const activity = async () => {
    const read = await f.socket.usageRead({ providerIds: ['codex'], timeZone: 'UTC' })
    expect(read).toMatchObject({ status: 'ready', persistence: 'saved' })
    return read.activity!
  }
  const original = f.socket.watcherControl.bind(f.socket)
  const reads = vi.spyOn(f.socket, 'watcherRead').mockRejectedValue(new Error('Synthetic lost projection'))
  let admitted: WatcherHostControl | undefined
  const writes = vi.spyOn(f.socket, 'watcherControl').mockImplementation(async packet => { admitted = packet; await original(packet); throw new Error('Synthetic lost acknowledgement') })
  expect(await f.call('start_thread', input)).toMatchObject({ code: 'DELIVERY_UNCERTAIN' })
  const packet = admitted!, target = packet.operation.target
  await expect.poll(async () => (await activity()).totals.prompts).toEqual({ user: 0, watcher: 1, wakeUp: 0, total: 1, steered: 0 })
  expect(await f.call('start_thread', input)).toMatchObject({ receipt: { operationId: packet.operation.id } })
  expect(await original(packet)).toMatchObject({ receipt: { operationId: packet.operation.id } })
  reads.mockRestore(); writes.mockRestore()
  expect(await f.call('read_operation', { operationId: packet.operation.id })).toMatchObject({ receipt: { deliveryState: 'accepted' } })
  expect((await activity()).totals.prompts.total).toBe(1)

  await expect.poll(() => f.socket.shell().host.threads.find(thread => thread.id === target.threadId)?.lastTurn?.status).toBe('running')
  const turnId = f.socket.shell().host.threads.find(thread => thread.id === target.threadId)!.lastTurn!.id
  const codexId = (await native.driver.requests()).findLast(item => item.method === 'turn/start')!.params!.threadId as string
  const aliases = JSON.parse(await readFile(join(native.root, 'codex-threads.json'), 'utf8')) as Record<string, { codexThreadId: string }>
  const nativeId = Object.entries(aliases).find(([, value]) => value.codexThreadId === codexId)![0]
  const steer = { requestId: f.requestId, retryKey: randomUUID(), target, delivery: 'steer', expectedTurnId: turnId, text: 'Synthetic counted steer' }
  expect(await f.call('send_to_thread', steer)).toMatchObject({ status: 'ok' })
  expect(await f.call('send_to_thread', steer)).toMatchObject({ status: 'ok' })
  await expect.poll(async () => (await activity()).totals.prompts).toEqual({ user: 0, watcher: 2, wakeUp: 0, total: 2, steered: 1 })
  const queue = { requestId: f.requestId, retryKey: randomUUID(), target, delivery: 'queue', text: 'Synthetic counted queue' }
  const queued = await f.call('send_to_thread', queue)
  expect(queued, JSON.stringify(queued)).toMatchObject({ status: 'ok', receipt: { deliveryState: 'queued' } })
  expect(await f.call('send_to_thread', queue)).toMatchObject({ receipt: queued.receipt })
  expect((await activity()).totals.prompts.total).toBe(2)
  await native.driver.completeTurn(nativeId, 'Synthetic first completion')
  await expect.poll(async () => (await activity()).totals.prompts.watcher).toBe(3)
  await expect.poll(async () => (await native.driver.requests()).filter(item => item.method === 'turn/start').length).toBe(2)
  await expect.poll(() => f.socket.shell().host.threads.find(thread => thread.id === target.threadId)?.lastTurn?.id).not.toBe(turnId)
  await expect.poll(() => f.socket.shell().host.threads.find(thread => thread.id === target.threadId)?.lastTurn?.status).toBe('running')
  await native.driver.completeTurn(nativeId, 'Synthetic queue completion')
  await expect.poll(() => f.socket.shell().host.threads.find(thread => thread.id === target.threadId)).toMatchObject({ status: 'idle', lastTurn: { status: 'completed' } })
  const now = { requestId: f.requestId, retryKey: randomUUID(), target, delivery: 'now', text: 'Synthetic counted send' }
  const sentNow = await f.call('send_to_thread', now)
  expect(sentNow.status, sentNow.status === 'refused' ? sentNow.code : undefined).toBe('ok')
  expect(await f.call('send_to_thread', now)).toMatchObject({ status: 'ok' })
  await expect.poll(async () => (await activity()).totals.prompts.watcher).toBe(4)
  await expect.poll(() => f.socket.shell().host.threads.find(thread => thread.id === target.threadId)?.lastTurn?.status).toBe('running')
  await native.driver.completeTurn(nativeId, 'Synthetic final machine completion')
  await expect.poll(() => f.socket.shell().host.threads.find(thread => thread.id === target.threadId)).toMatchObject({ status: 'idle', lastTurn: { status: 'completed' } })
  const laterModel = f.socket.shell().host.models.find(model => model.providerId === 'codex' && model.id !== f.model.id && model.ready)!
  expect((await f.socket.command({ type: 'configure-thread', threadId: target.threadId, modelId: laterModel.id })).error).toBeNull()
  expect((await f.socket.command({ type: 'manual-send', threadId: target.threadId, draftId: randomUUID(), text: 'Synthetic user continuation' })).error).toBeNull()
  await expect.poll(async () => (await activity()).totals.prompts.total).toBe(5)
  const final = await activity()
  expect(final.totals.prompts).toEqual({ user: 1, watcher: 4, wakeUp: 0, total: 5, steered: 1 })
  expect(final.models).toEqual(expect.arrayContaining([
    // No token report names a served model here, so each prompt counts under the model it was sent on (ADR-0083).
    expect.objectContaining({ modelId: canonicalModelId('codex', f.model.id), prompts: { user: 0, watcher: 4, wakeUp: 0, total: 4, steered: 1 } }),
    expect.objectContaining({ modelId: canonicalModelId('codex', laterModel.id), prompts: { user: 1, watcher: 0, wakeUp: 0, total: 1, steered: 0 } }),
  ]))
  const beforeRestart = await native.driver.requests()
  expect(beforeRestart.filter(item => item.method === 'turn/start')).toHaveLength(4)
  expect(beforeRestart.filter(item => item.method === 'turn/steer')).toHaveLength(1)

  await f.socket.close(); await remote.host.close()
  remote.host = await startFixtureHeadlessHost({ dataDirectory: remote.root, port: 0, providers: { codex: native.adapter }, sottoVersion: '0.1.38-owl.20261013.1' })
  remote.url = 'http://127.0.0.1:' + remote.host.descriptor!.port
  const socket = new SocketHostService({ url: remote.url, token: f.pairing.token, watcherEnabled: true }); remote.clients.push(socket)
  await socket.connect()
  expect(await socket.watcherControl(packet)).toMatchObject({ receipt: { operationId: packet.operation.id } })
  expect((await socket.usageRead({ providerIds: ['codex'], timeZone: 'UTC' })).activity!.totals.prompts).toEqual(final.totals.prompts)
  expect((await native.driver.requests()).filter(item => item.method === 'turn/start')).toHaveLength(4)
})

it('refuses start before the wire when the owning-host path is missing', async () => {
  const f = await master()
  const spy = vi.spyOn(f.socket, 'watcherControl')
  f.router.replace({ ...f.connection, service: { ...f.connection.service,
    shell: () => f.socket.shell(), command: command => f.socket.command(command), subscribe: listener => f.socket.subscribe(listener), supportsWatcherControl: false, supportsWatcherReads: false } })
  expect(await f.call('start_thread', f.start())).toMatchObject({ code: 'HOST_FEATURE_UNAVAILABLE' })
  expect(spy).not.toHaveBeenCalled(); expect(f.watcher.startsInFlight()).toBe(0)
  expect(await f.call('list_projects', {})).toMatchObject({ status: 'ok', projects: expect.arrayContaining([expect.objectContaining({ target: { hostId: f.pairing.hostId, projectId: f.project.id }, controlAvailable: false })]) })
})

it('publishes the host user’s turn and holds automated prompts behind it before another writer', async () => {
  // Turns here end only when the test ends them, so the user's turn, and its pause, last while the test reads them.
  const native = await codexFixture(undefined, false); cleanups.push(native.cleanup)
  const f = await master(native.adapter), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start-refused')
  const codexId = (await native.driver.requests()).findLast(item => item.method === 'turn/start')!.params!.threadId as string
  const aliases = JSON.parse(await readFile(join(native.root, 'codex-threads.json'), 'utf8')) as Record<string, { codexThreadId: string }>
  await native.driver.completeTurn(Object.entries(aliases).find(([, value]) => value.codexThreadId === codexId)![0], 'Synthetic start completion')
  await vi.waitFor(() => expect(f.socket.shell().host.threads.find(item => item.id === first.target.threadId)?.lastTurn?.status).toBe('completed'))
  const confirmation = f.watcher.prepareStopAll()
  if (confirmation.status !== 'ok') throw new Error('stop-preview-refused')
  await f.socket.command({ type: 'manual-send', threadId: first.target.threadId, draftId: randomUUID(), text: 'Synthetic phone instruction' })
  await vi.waitFor(() => expect(f.watcher.state().watchedThreads[0]).toMatchObject({ watched: true, paused: true, participation: [{ state: 'participating' }] }))
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, text: 'Synthetic refused', delivery: 'queue' })).toMatchObject({ code: 'THREAD_BUSY' })
  expect(await f.watcher.stopAll(confirmation.confirmationId)).toMatchObject({ code: 'TARGET_CHANGED' })
})

it('keeps the prior paired fence after a host user changes a watched thread no request took part in', async () => {
  // Paired requests do not share the owning host's request order, so its local takeover marker grants and fences nothing
  // for them: only a taken-over participation does, as before the local resume rule (#1157, Bug Bot finding 1).
  const f = await master(), threadId = randomUUID()
  expect((await f.socket.command({ type: 'create-thread', threadId, projectId: f.project.id, modelId: f.model.id,
    title: 'Synthetic user-started remote worker', runtimeMode: 'approval-required', workingCopy: 'shared' })).error).toBeNull()
  const target = { hostId: f.pairing.hostId, threadId }
  await expect.poll(() => f.socket.shell().host.threads.some(thread => thread.id === threadId)).toBe(true)
  expect(await f.watcher.watchThread({ target })).toMatchObject({ status: 'ok' })
  const effort = f.model.reasoningEfforts?.at(-1)
  expect((await f.socket.command({ type: 'configure-thread', threadId, ...(effort ? { reasoningEffort: effort } : { runtimeMode: 'approval-required' as const }) })).error).toBeNull()
  await expect.poll(() => f.watcher.state().watchedThreads.find(item => item.target.threadId === threadId)).toMatchObject({ watched: true, paused: false })
  const sent = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target, delivery: 'now', text: 'Synthetic desktop prompt after host change' })
  expect(sent, JSON.stringify(sent)).toMatchObject({ status: 'ok' })
})

it('rechecks a late native question at the owning Codex writer, without answering', async () => {
  const native = await codexFixture(undefined, false); cleanups.push(native.cleanup)
  const f = await master(native.adapter), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start-refused')
  const target = first.target, codexId = (await native.driver.requests()).findLast(item => item.method === 'turn/start')!.params!.threadId as string
  const aliases = JSON.parse(await readFile(join(native.root, 'codex-threads.json'), 'utf8')) as Record<string, { codexThreadId: string }>
  const nativeId = Object.entries(aliases).find(([, value]) => value.codexThreadId === codexId)![0]
  await native.driver.completeTurn(nativeId, 'Synthetic completion')
  await vi.waitFor(() => expect(f.socket.shell().host.threads.find(item => item.id === target.threadId)?.lastTurn?.status).toBe('completed'))
  // Hold a real owning read from before refusal until the control reply has already refunded this send.
  vi.spyOn(f.watcher as unknown as { scheduleRemote: () => void }, 'scheduleRemote').mockImplementation(() => undefined)
  const background = f.watcher as unknown as { remoteTimer?: unknown; remoteFlushing: boolean; reconciling?: Promise<void>; reconcileRemote(hostId: string): Promise<void> }
  await expect.poll(() => !background.remoteTimer && !background.remoteFlushing && !background.reconciling).toBe(true)
  const gate = heldOperation(), olderProjection = heldOperation()
  const read = f.socket.watcherRead.bind(f.socket)
  // A send to a watched thread first refreshes the owning host's fences; only the read started once the writer holds is
  // the older one this test keeps back.
  let held = false, armed = false
  void gate.entered.then(() => { armed = true })
  vi.spyOn(f.socket, 'watcherRead').mockImplementation(async packet => {
    const projection = await read(packet)
    if (!packet.call && !held && armed) { held = true; await olderProjection.wait() }
    return projection
  })
  const prepare = native.adapter.prepareSkillInput.bind(native.adapter)
  vi.spyOn(native.adapter, 'prepareSkillInput').mockImplementation(async (...args) => { const result = await prepare(...args); if (args[1] === 'Synthetic held machine') await gate.wait(); return result })
  const sendInput = { requestId: f.requestId, retryKey: randomUUID(), target, delivery: 'now', text: 'Synthetic held machine' }
  const send = () => f.call('send_to_thread', sendInput)
  const lateQuestion = send()
  let reconciliation: Promise<void> | undefined
  try {
    await gate.entered
    const operationId = f.control.watcherRecords.copy().operations.at(-1)!.id
    reconciliation = background.reconcileRemote(target.hostId)
    await olderProjection.entered
    await native.driver.raiseQuestion(nativeId, 'Synthetic late question')
    await vi.waitFor(() => expect(f.socket.shell().host.threads.find(item => item.id === target.threadId)?.requests.length).toBe(1))
    gate.release()
    await expect.poll(() => f.control.watcherRecords.copy().operations.find(item => item.id === operationId)?.deliveryState).toBe('failed')
    olderProjection.release()
    await reconciliation
    const refused = await lateQuestion
    expect(refused).toMatchObject({ code: 'PENDING_USER_REQUEST', receipt: { deliveryState: 'failed' } })
    const promptCount = () => f.watcher.state().requests.find(item => item.id === f.requestId)!.participants[0]!.promptCount
    expect(promptCount()).toBe(1)
    expect(await send()).toMatchObject({ code: 'PENDING_USER_REQUEST', receipt: refused.receipt })
    expect(promptCount()).toBe(1)
    const before = await native.driver.requests()
    expect(before.filter(item => item.method === 'turn/start')).toHaveLength(1)
    expect(before.filter(item => item.method === 'request/answer')).toHaveLength(0)
    // A machine stop cancels the held question without answering it.
    expect(await f.call('stop_thread', { requestId: f.requestId, retryKey: randomUUID(), target })).toMatchObject({ status: 'ok' })
    expect((await native.driver.requests()).filter(item => item.method === 'request/answer')).toHaveLength(0)
  } finally { gate.release(); olderProjection.release(); await Promise.all([lateQuestion, reconciliation]); vi.restoreAllMocks() }
}, 60_000)

it('keeps remote receipts and ownership across host restart and never replays the original start', async () => {
  const f = await master(), input = f.start()
  let packet: WatcherHostControl | undefined
  const original = f.socket.watcherControl.bind(f.socket)
  vi.spyOn(f.socket, 'watcherControl').mockImplementation(async request => { packet = request; return original(request) })
  const first = await f.call('start_thread', input)
  expect(first.status).toBe('ok')
  await f.socket.close(); await remote.host.close()
  remote.host = await startFixtureHeadlessHost({ dataDirectory: remote.root, port: 0, providers: { codex: remote.native } })
  remote.url = 'http://127.0.0.1:' + remote.host.descriptor!.port
  const socket = new SocketHostService({ url: remote.url, token: f.pairing.token, watcherEnabled: true }); remote.clients.push(socket)
  await socket.connect()
  expect(await socket.watcherControl(packet!)).toMatchObject({ receipt: { operationId: packet!.operation.id } })
  expect(remote.host.service.state().host.threads.filter(item => item.title === input.title)).toHaveLength(1)
  expect((await socket.watcherRead({ master: packet!.master })) as object).toMatchObject({ operations: [expect.objectContaining({ id: packet!.operation.id })] })
})

it('routes steer and queue by turn identity and fences a native takeover before queued dispatch', async () => {
  const native = await codexFixture(undefined, false, 10_000); cleanups.push(native.cleanup)
  const f = await master(native.adapter), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok') throw new Error('start-refused')
  const target = first.target
  await vi.waitFor(() => expect(f.socket.shell().host.threads.find(item => item.id === target.threadId)?.lastTurn?.status).toBe('running'))
  const thread = f.socket.shell().host.threads.find(item => item.id === target.threadId)!
  const codexId = (await native.driver.requests()).findLast(item => item.method === 'turn/start')!.params!.threadId as string
  const aliases = JSON.parse(await readFile(join(native.root, 'codex-threads.json'), 'utf8')) as Record<string, { codexThreadId: string }>
  const nativeId = Object.entries(aliases).find(([, value]) => value.codexThreadId === codexId)![0]
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target, delivery: 'steer', expectedTurnId: 'wrong', text: 'Synthetic stale steer' })).toMatchObject({ code: 'STEER_UNAVAILABLE' })
  const steered = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target, delivery: 'steer', expectedTurnId: thread.lastTurn!.id, text: 'Synthetic steer' })
  expect(steered.status, steered.status === 'refused' ? steered.code : undefined).toBe('ok')
  const queued = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target, delivery: 'queue', text: 'Synthetic fenced queue' })
  expect(queued).toMatchObject({ status: 'ok', receipt: { deliveryState: 'queued' } })
  await native.driver.typeInProvider(nativeId, 'Synthetic native instruction')
  // The background poll can finish before it discovers this rollout. Establish the user's turn before releasing the queue.
  await native.adapter.refreshThread(nativeId)
  await vi.waitFor(() => expect(f.watcher.state().watchedThreads[0]?.paused).toBe(true))
  await native.driver.completeTurn(nativeId, 'Synthetic completion')
  await vi.waitFor(() => expect(f.watcher.state().receipts.find(item => item.id === (queued.status === 'ok' ? queued.receipt.operationId : ''))?.deliveryState).toBe('failed'))
  const written = await native.driver.requests()
  expect(written.filter(item => item.method === 'turn/start')).toHaveLength(1)
  expect(written.filter(item => item.method === 'turn/steer')).toHaveLength(1)
  expect(written.filter(item => item.method === 'request/answer')).toHaveLength(0)
}, 60_000)

it('picks a default send’s delivery on the desktop and sends a paired host the one it picked (ADR-0130)', async () => {
  const native = await codexFixture(undefined, false, 10_000); cleanups.push(native.cleanup)
  const f = await master(native.adapter), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok') throw new Error('start-refused')
  const target = first.target
  await vi.waitFor(() => expect(f.socket.shell().host.threads.find(item => item.id === target.threadId)?.lastTurn?.status).toBe('running'))
  const turnId = f.socket.shell().host.threads.find(item => item.id === target.threadId)!.lastTurn!.id
  const codexId = (await native.driver.requests()).findLast(item => item.method === 'turn/start')!.params!.threadId as string
  const aliases = JSON.parse(await readFile(join(native.root, 'codex-threads.json'), 'utf8')) as Record<string, { codexThreadId: string }>
  const nativeId = Object.entries(aliases).find(([, value]) => value.codexThreadId === codexId)![0]
  const packets: WatcherHostControl[] = []
  const original = f.socket.watcherControl.bind(f.socket)
  vi.spyOn(f.socket, 'watcherControl').mockImplementation(packet => { packets.push(structuredClone(packet)); return original(packet) })
  // A head fence comes before the picked delivery in the call as made; the host still finds the digest it was sent.
  const head = await vi.waitFor(() => { const id = lastUserMessageIdOf(f.socket.shell().host.threads.find(item => item.id === target.threadId)!); if (!id) throw new Error('No head yet'); return id })
  const steered = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target, text: 'Synthetic default steer', expectedLastUserMessageId: head })
  expect(steered, JSON.stringify(steered)).toMatchObject({ status: 'ok', delivery: 'steer' })
  expect(packets.at(-1)!.call.input).toMatchObject({ delivery: 'steer', expectedTurnId: turnId, expectedLastUserMessageId: head })
  await vi.waitFor(async () => expect((await native.driver.requests()).filter(item => item.method === 'turn/steer')).toHaveLength(1))
  await native.driver.completeTurn(nativeId, 'Synthetic completion')
  await vi.waitFor(() => expect(f.socket.shell().host.threads.find(item => item.id === target.threadId)).toMatchObject({ status: 'idle', lastTurn: { status: 'completed' } }))
  const sent = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target, text: 'Synthetic default now' })
  expect(sent, JSON.stringify(sent)).toMatchObject({ status: 'ok', delivery: 'now' })
  expect(packets.at(-1)!.call.input).toMatchObject({ delivery: 'now' })
  await vi.waitFor(async () => expect((await native.driver.requests()).filter(item => item.method === 'turn/start')).toHaveLength(2))
}, 60_000)

it('fences native input arriving at a prepared paired queue writer before another turn starts', async () => {
  // Only the writer's targeted read can ingest the native input added while preparation is held.
  const native = await codexFixture(undefined, false, 10_000, { pollIntervalMs: 600_000 }); cleanups.push(native.cleanup)
  const f = await master(native.adapter), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok') throw new Error('start-refused')
  const target = first.target
  await vi.waitFor(() => expect(f.socket.shell().host.threads.find(item => item.id === target.threadId)?.lastTurn?.status).toBe('running'))
  const codexId = (await native.driver.requests()).findLast(item => item.method === 'turn/start')!.params!.threadId as string
  const aliases = JSON.parse(await readFile(join(native.root, 'codex-threads.json'), 'utf8')) as Record<string, { codexThreadId: string }>
  const nativeId = Object.entries(aliases).find(([, value]) => value.codexThreadId === codexId)![0]
  const gate = heldOperation(), prepare = native.adapter.prepareSkillInput.bind(native.adapter)
  vi.spyOn(native.adapter, 'prepareSkillInput').mockImplementation(async (...args) => {
    const result = await prepare(...args)
    if (args[1] === 'Synthetic held native queue') await gate.wait()
    return result
  })
  const queued = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target, delivery: 'queue', text: 'Synthetic held native queue' })
  expect(queued).toMatchObject({ status: 'ok', receipt: { deliveryState: 'queued' } })
  if (queued.status !== 'ok') throw new Error('queue-refused')
  try {
    await native.driver.completeTurn(nativeId, 'Synthetic completion before late input')
    await gate.entered
    // The user's input moves the owning host's watch to a new generation, which fences the prepared send.
    const owner = (remote.host.service as unknown as { options: { watcher: WatcherService } }).options.watcher
    const generation = () => owner.state().standingWatches?.find(item => item.target.threadId === target.threadId)?.generation ?? -1
    const before = generation()
    await native.typeUnseen(nativeId, 'Synthetic native input after preparation')
    gate.release()
    await vi.waitFor(() => expect(generation()).toBeGreaterThan(before))
    await vi.waitFor(() => expect(f.watcher.state().receipts.find(item => item.id === queued.receipt.operationId)?.deliveryState).toBe('failed'))
    const written = await native.driver.requests()
    expect(written.filter(item => item.method === 'turn/start')).toHaveLength(1)
    expect(written.filter(item => item.method === 'turn/steer')).toHaveLength(0)
    expect(written.filter(item => item.method === 'request/answer')).toHaveLength(0)
  } finally { gate.release() }
}, 60_000)

it('settles a refused paired queue send even when the takeover clears the queue before the send finishes', async () => {
  const native = await codexFixture(undefined, false, 10_000, { pollIntervalMs: 600_000 }); cleanups.push(native.cleanup)
  const f = await master(native.adapter), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok') throw new Error('start-refused')
  const target = first.target
  await vi.waitFor(() => expect(f.socket.shell().host.threads.find(item => item.id === target.threadId)?.lastTurn?.status).toBe('running'))
  const codexId = (await native.driver.requests()).findLast(item => item.method === 'turn/start')!.params!.threadId as string
  const aliases = JSON.parse(await readFile(join(native.root, 'codex-threads.json'), 'utf8')) as Record<string, { codexThreadId: string }>
  const nativeId = Object.entries(aliases).find(([, value]) => value.codexThreadId === codexId)![0]
  const text = 'Synthetic refused native queue'
  const owning = remote.host.service as unknown as { options: { watcher: WatcherService; control: {
    finishTurn(turn: unknown, error?: string): Promise<void>; cancelWatcherQueue(operationIds: ReadonlySet<string>): Promise<void>
    followupStore: { peek(): { items: readonly { text: string; status: string }[] } } } } }
  const owner = owning.options.watcher, control = owning.options.control
  const gate = heldOperation(), prepare = native.adapter.prepareSkillInput.bind(native.adapter)
  vi.spyOn(native.adapter, 'prepareSkillInput').mockImplementation(async (...args) => {
    const result = await prepare(...args)
    if (args[1] === text) await gate.wait()
    return result
  })
  // The owning queue has saved the refused send as failed but has not finished its turn. The takeover that the
  // native input causes lands in this gap and removes the queue item: the item's failure must already be recorded.
  // A cancel that came while the item was still dispatching would keep it, so the takeover's cancel waits for the failure.
  const queueItem = () => control.followupStore.peek().items.find(item => item.text === text)
  const finishing = heldOperation(), finish = control.finishTurn.bind(control), cancel = control.cancelWatcherQueue.bind(control)
  let held = false
  vi.spyOn(control, 'finishTurn').mockImplementation(async (turn, error) => {
    if (error !== undefined && !held && queueItem()?.status === 'failed') { held = true; await finishing.wait() }
    return finish(turn, error)
  })
  vi.spyOn(control, 'cancelWatcherQueue').mockImplementation(async operationIds => {
    if (queueItem()?.status === 'dispatching') await vi.waitFor(() => expect(queueItem()?.status).toBe('failed'))
    return cancel(operationIds)
  })
  const queued = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target, delivery: 'queue', text })
  expect(queued).toMatchObject({ status: 'ok', receipt: { deliveryState: 'queued' } })
  if (queued.status !== 'ok') throw new Error('queue-refused')
  try {
    await native.driver.completeTurn(nativeId, 'Synthetic completion before refused input')
    await gate.entered
    // The user's input moves the owning host's watch to a new generation, which fences the prepared send.
    const generation = () => owner.state().standingWatches?.find(item => item.target.threadId === target.threadId)?.generation ?? -1
    const before = generation()
    await native.typeUnseen(nativeId, 'Synthetic native input before the refused send')
    gate.release()
    await finishing.entered
    await vi.waitFor(() => expect(generation()).toBeGreaterThan(before))
    await vi.waitFor(() => expect(queueItem()).toBeUndefined())
    finishing.release()
    await vi.waitFor(() => expect(owner.state().receipts.find(item => item.id === queued.receipt.operationId)?.deliveryState).toBe('failed'))
    await vi.waitFor(() => expect(f.watcher.state().receipts.find(item => item.id === queued.receipt.operationId)?.deliveryState).toBe('failed'))
    // The count of starts still working can follow the failed receipt by an update (it failed CI twice when read at once), so it is waited for too.
    await vi.waitFor(() => expect(f.watcher.startsInFlight()).toBe(0))
    const written = await native.driver.requests()
    expect(written.filter(item => item.method === 'turn/start')).toHaveLength(1)
  } finally { gate.release(); finishing.release() }
}, 60_000)

it('refuses changed operation identities and master ceilings on the owning host', async () => {
  const f = await master(), original = f.socket.watcherControl.bind(f.socket)
  let packet: WatcherHostControl | undefined
  vi.spyOn(f.socket, 'watcherControl').mockImplementation(async request => { packet = request; return original(request) })
  expect((await f.call('start_thread', f.start())).status).toBe('ok')
  expect(await original({ ...packet!, operation: { ...packet!.operation, id: randomUUID() } })).toMatchObject({ code: 'RETRY_KEY_CONFLICT' })
  expect(await original({ ...packet!, request: { ...packet!.request, rootUserMessageId: 'different-root' } })).toMatchObject({ code: 'INVALID_INPUT' })
  expect(await original({ ...packet!, ceiling: 'full-access' })).toMatchObject({ code: 'RETRY_KEY_CONFLICT' })
  expect(await original({ ...packet!, master: { ...packet!.master, projectId: 'changed-master-project' } })).toMatchObject({ code: 'RETRY_KEY_CONFLICT' })
  expect(await original({ ...packet!, operation: { ...packet!.operation, draftId: undefined } })).toMatchObject({ code: 'INVALID_INPUT' })
  const changedInput = { ...packet!.call.input, requestId: randomUUID() }
  const mismatch = { ...packet!, operation: { ...packet!.operation, digest: createHash('sha256').update(JSON.stringify([packet!.call.name, changedInput])).digest('hex') }, call: { ...packet!.call, input: changedInput } } as WatcherHostControl
  expect(await original(mismatch)).toMatchObject({ code: 'INVALID_INPUT' })
  const phone = await pairedDesktop(false)
  const forged = phone.socket as unknown as { call(op: HostOperation): Promise<unknown> }
  await expect(forged.call({ op: 'watcher-control', request: packet! })).rejects.toMatchObject({ code: 'forbidden' })
  const raw = f.socket as unknown as { call(op: object): Promise<unknown> }
  await expect(raw.call({ op: 'command', command: { type: 'manual-send', threadId: packet!.operation.target.threadId, text: 'Synthetic forged', origin: packet } })).rejects.toMatchObject({ code: 'invalid_request' })
})

it('refuses a mode wider than the owning host lets this computer give and keeps a confirmed remote Stop all after the master default changes', async () => {
  const f = await master()
  await f.control.commandShell({ type: 'configure', patch: { newThreadRuntimeMode: 'full-access' } })
  expect(await f.call('start_thread', { ...f.start(), permission: { kind: 'runtime', mode: 'full-access' } })).toMatchObject({ code: 'PERMISSION_TOO_WIDE' })
  expect(f.watcher.startsInFlight()).toBe(0)
  const acceptedInput = { ...f.start(), permission: { kind: 'runtime' as const, mode: 'approval-required' } }
  const first = await f.call('start_thread', acceptedInput)
  expect(first.status).toBe('ok')
  await f.control.commandShell({ type: 'configure', patch: { newThreadRuntimeMode: 'approval-required' } })
  const confirmation = f.watcher.prepareStopAll()
  if (confirmation.status !== 'ok' || first.status !== 'ok') throw new Error('stop-preview-refused')
  expect(confirmation.targets).toEqual([first.target])
  remote.native.event({ type: 'ready', threadId: (await remote.native.snapshot()).threads.find(item => item.title === 'Synthetic remote worker')!.id, text: 'Synthetic progress during confirmation' })
  await f.socket.command({ type: 'refresh', provider: 'codex' })
  await vi.waitFor(() => expect(f.socket.shell().host.threads.find(item => item.id === first.target.threadId)?.status).toBe('idle'))
  expect(remote.host.service.state().host.threads.find(item => item.id === first.target.threadId)?.status, 'Owning host after the completion event').toBe('idle')
  const progress = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'now', text: 'Synthetic follow-up during confirmation' })
  expect(progress.status, progress.status === 'refused' ? progress.code : undefined).toBe('ok')
  expect(progress).toMatchObject({ limits: { promptCount: 2 } })
  const stopped = await f.watcher.stopAll(confirmation.confirmationId)
  // Should the stop come back unconfirmed, say which refusal each operation on the thread recorded, here and on the owning host.
  const outcomes = (receipts: { action: string; deliveryState: string; refusalCode?: string | undefined; target: { threadId: string } }[]) =>
    receipts.filter(item => item.target.threadId === first.target.threadId).map(item => `${item.action}:${item.deliveryState}:${item.refusalCode ?? '-'}`)
  const owner = (remote.host.service as unknown as { options: { watcher: WatcherService } }).options.watcher
  expect(stopped, JSON.stringify({ master: outcomes(f.watcher.state().receipts), owner: outcomes(owner.state().receipts) }))
    .toMatchObject({ status: 'ok', results: [{ target: first.target, status: expect.stringMatching(/stopped|requested/u) }] })
  expect(f.watcher.state().requests.find(item => item.id === f.requestId)?.state).toBe('stopped')
  expect(f.watcher.state().watchedThreads.find(item => item.target.threadId === first.target.threadId)?.participation[0]?.automationStopped).toBe(true)
  const writes = vi.spyOn(f.socket, 'watcherControl')
  expect(await f.call('start_thread', acceptedInput)).toMatchObject({ status: 'ok', receipt: { operationId: first.receipt.operationId } })
  expect(writes).not.toHaveBeenCalled()
  expect(await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'now', text: 'Synthetic stopped request refusal' })).toMatchObject({ code: 'REQUEST_NOT_ACTIVE' })
})

/** A Full access thread the host's own user opened on `f`'s paired host, a send to it, and the permission a start there is held to. */
async function fullAccessHostThread(f: Awaited<ReturnType<typeof master>>) {
  const threadId = randomUUID(), target = { hostId: f.pairing.hostId, threadId }
  await remote.host.service.command({ type: 'create-thread', threadId, projectId: f.project.id, title: 'Synthetic full-access thread',
    titleSource: 'user', modelId: f.model.id, runtimeMode: 'full-access' }, desktopWindowClient())
  await expect.poll(() => f.socket.shell().host.threads.find(thread => thread.id === threadId)?.runtimeMode).toBe('full-access')
  // The aggregate list and one naming the host give the permission a start there is held to. A send is held to none (#1145).
  const listed = async (input: { hostId?: string }) => {
    // Models come only when asked for (#1191).
    const projects = await f.call('list_projects', { ...input, includeModels: true })
    if (projects.status !== 'ok') throw new Error('list-refused')
    return projects.workersByHost?.find(item => item.hostId === f.pairing.hostId)?.workers.find(item => item.modelId === f.model.id)?.defaultPermission
  }
  const send = (text: string) => f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target, text, delivery: 'now' })
  const startFullAccess = () => f.call('start_thread', { ...f.start(), permission: { kind: 'runtime', mode: 'full-access' } })
  return { target, listed, send, startFullAccess }
}

it('sends to a full-access thread on a paired host above the new-thread default, and starts none wider than it (#1145)', async () => {
  const f = await master()
  await allowAnswers(f, true)
  // As on a real desktop: Settings saves the default on this computer only (ADR-0074), so the host keeps none of its own.
  await f.control.commandShell({ type: 'configure', patch: { newThreadRuntimeMode: 'approval-required' } })
  expect(remote.host.service.state().configuration.newThreadRuntimeMode).toBeUndefined()
  const { target, listed, send, startFullAccess } = await fullAccessHostThread(f)
  expect(await listed({})).toEqual({ kind: 'runtime', mode: 'approval-required' })
  expect(await listed({ hostId: f.pairing.hostId })).toEqual({ kind: 'runtime', mode: 'approval-required' })
  const writes = vi.spyOn(f.socket, 'watcherControl')
  const sent = await send('Synthetic full-access send')
  expect(sent, JSON.stringify(sent)).toMatchObject({ status: 'ok' })
  expect(writes).toHaveBeenCalledOnce()
  // A start there is still held to the new-thread default, in the same words, before anything crosses the wire.
  expect(await startFullAccess()).toEqual({ status: 'refused', code: 'PERMISSION_TOO_WIDE', retryable: false,
    message: 'Watcher cannot give a thread more permission than your new-thread default. Nothing was sent or started. To give it more, widen New threads start with in Settings → Threads first.' })
  expect(writes).toHaveBeenCalledOnce()
  // A restarted host learns again from the desktop's next read whether it may answer, so restored operations are not held back.
  const owner = (remote.host.service as unknown as { options: { watcher: WatcherService } }).options.watcher
  const answers = (owner as unknown as { remoteAnswers: Map<string, () => boolean> }).remoteAnswers
  answers.clear()
  expect(await f.call('read_thread', { target })).toMatchObject({ status: 'ok' })
  expect(answers.get(f.pairing.clientId)?.()).toBe(true)
})

it('sends to a full-access thread on a paired host where this computer may not answer, and starts there no wider than Ask for approval', async () => {
  const f = await master()
  await allowAnswers(f, false)
  await f.control.commandShell({ type: 'configure', patch: { newThreadRuntimeMode: 'full-access' } })
  const { listed, send, startFullAccess } = await fullAccessHostThread(f)
  expect(await listed({})).toEqual({ kind: 'runtime', mode: 'approval-required' })
  expect(await listed({ hostId: f.pairing.hostId })).toEqual({ kind: 'runtime', mode: 'approval-required' })
  // A start is held to Ask for approval there whatever the default, and says why before it crosses the wire.
  const held = { status: 'refused', code: 'PERMISSION_TOO_WIDE', message: expect.stringContaining('does not let this computer answer') }
  const writes = vi.spyOn(f.socket, 'watcherControl')
  expect(await startFullAccess()).toMatchObject(held)
  expect(writes).not.toHaveBeenCalled()
  // A send gives the thread nothing it did not have, so the host takes it: a paired desktop may send there without an answers grant.
  const sent = await send('Synthetic send where this computer may not answer')
  expect(sent, JSON.stringify(sent)).toMatchObject({ status: 'ok' })
  expect(writes).toHaveBeenCalledOnce()
  // The host holds a start back itself: with this computer's own check out of the way, the host refuses it.
  vi.spyOn(f.watcher as unknown as { permissionLimits: () => object }, 'permissionLimits').mockReturnValue({})
  const threads = remote.host.service.state().host.threads.length
  const start = await startFullAccess()
  expect(start, JSON.stringify(start)).toMatchObject(held)
  expect(writes).toHaveBeenCalledTimes(2)
  expect(remote.host.service.state().host.threads).toHaveLength(threads)
})

it('refuses a model without an asking mode on a host where this computer may not answer, rather than fit it to one that skips asking', async () => {
  const f = await master()
  await f.control.commandShell({ type: 'configure', patch: { newThreadRuntimeMode: 'full-access' } })
  // The router reads the host through `view` where it can and `shell` elsewhere; both see the same catalog.
  for (const read of ['shell', 'view'] as const) {
    const original = f.socket[read].bind(f.socket)
    vi.spyOn(f.socket, read).mockImplementation(() => {
      const state = original()
      return { ...state, host: { ...state.host, models: state.host.models.map(model => model.id === f.model.id ? { ...model, runtimeModes: ['auto', 'full-access'] as const } : model) } }
    })
  }
  const projects = await f.call('list_projects', { hostId: f.pairing.hostId, includeModels: true })
  if (projects.status !== 'ok') throw new Error('list-refused')
  expect(projects.workersByHost?.[0]?.workers.find(item => item.modelId === f.model.id)).toMatchObject({ defaultPermission: null, permissionComparable: false })
  const writes = vi.spyOn(f.socket, 'watcherControl')
  expect(await f.call('start_thread', f.start())).toMatchObject({ status: 'refused', code: 'PERMISSION_TOO_WIDE', message: expect.stringContaining('does not let this computer answer') })
  expect(writes).not.toHaveBeenCalled()
})

it('keeps remote Stop all ownership while desktop room IPC is held and flushes before its own answer', async () => {
  // The window's room, put back together from the updates main sends it (#1450).
  let held: WatcherRoomHeld | null = null
  const f = await master(), sent = vi.fn<(payload: WatcherRoomState | WatcherRoomUpdate) => boolean>(payload => { held = applyWatcherRoomUpdate(held, payload as WatcherRoomUpdate); return true })
  const timers: (() => void)[] = []
  const desktop = createWatcherRoomDesktop({ watcherEnabled: true, streamingPublishCost: true, watcher: f.watcher,
    send: sent, schedule: run => { timers.push(run); return () => undefined } })!
  const ipc = createIpcHarness(); ipc.cleanup()
  const cleanup = registerIpc(ipc.ipc, { settings: ipc.settings, history: ipc.history, startup: ipc.startup, hotkeys: ipc.hotkeys,
    app: ipc.app, trustedSenders: () => [{ role: 'main', webContents: ipc.trustedContents, url: ipc.trustedUrl }], watcher: desktop.bridge })
  cleanups.push(async () => { cleanup(); desktop.dispose() })
  const observed = vi.fn(), off = f.watcher.subscribe(observed); cleanups.push(async () => off())
  const started = await f.call('start_thread', f.start())
  if (started.status !== 'ok') throw new Error('start-refused')
  expect(timers.length).toBeGreaterThan(0)
  expect(observed.mock.calls.length).toBeGreaterThan(sent.mock.calls.length)
  const preview = await ipc.ipc.invoke(WATCHER_PREPARE_STOP_ALL) as WatcherPrepareStopAllResult
  if (preview.status !== 'ok') throw new Error('stop-preview-refused')
  const original = f.socket.watcherControl.bind(f.socket)
  let stopId: string | undefined
  const writes = vi.spyOn(f.socket, 'watcherControl').mockImplementation(async packet => {
    if (packet.call.name === 'stop_thread') {
      stopId = packet.operation.id
      const before = sent.mock.calls.length
      await (f.watcher as unknown as { reconcileRemote(hostId: string): Promise<void> }).reconcileRemote(packet.operation.target.hostId)
      expect(sent).toHaveBeenCalledTimes(before)
    }
    return original(packet)
  })
  const stop = f.watcher.stopAll.bind(f.watcher)
  let ownResult: WatcherStopAllResult | undefined
  vi.spyOn(f.watcher, 'stopAll').mockImplementation(async id => { ownResult = await stop(id); return ownResult })
  const answer = await ipc.ipc.invoke(WATCHER_STOP_ALL, { confirmationId: preview.confirmationId })
  expect(answer).toMatchObject({ status: 'ok', results: [{ target: started.target, status: expect.stringMatching(/stopped|requested/u) }] })
  expect(answer).toBe(ownResult)
  if (ownResult?.status !== 'ok') throw new Error('stop-refused')
  // The window holds what the operation's own answer says, from a room built when its update went (#1450).
  expect((held as WatcherRoomHeld | null)?.room).toMatchObject({ requests: ownResult.state.requests, receipts: ownResult.state.receipts,
    currentOptions: ownResult.state.currentOptions })
  const count = sent.mock.calls.length
  for (const run of timers.splice(0)) run()
  expect(sent).toHaveBeenCalledTimes(count)
  expect(writes.mock.calls.filter(([packet]) => packet.call.name === 'stop_thread')).toHaveLength(1)
  expect(await f.socket.watcherRead({ master: f.control.watcherRecords.copy().current!, call: { name: 'read_operation', input: { operationId: stopId! } } })).toMatchObject({ status: 'ok', receipt: { operationId: stopId, deliveryState: 'accepted' } })
})

it('keeps a remote Stop all in flight while reconciliation reads the owning host', async () => {
  const f = await master(), started = await f.call('start_thread', f.start())
  if (started.status !== 'ok') throw new Error('start-refused')
  const confirmation = f.watcher.prepareStopAll()
  if (confirmation.status !== 'ok') throw new Error('stop-preview-refused')
  const original = f.socket.watcherControl.bind(f.socket)
  let stopId: string | undefined
  vi.spyOn(f.socket, 'watcherControl').mockImplementation(async packet => {
    if (packet.call.name === 'stop_thread') {
      stopId = packet.operation.id
      // The master's stop is dispatching, but the owning host has not admitted it.
      await (f.watcher as unknown as { reconcileRemote(hostId: string): Promise<void> }).reconcileRemote(packet.operation.target.hostId)
    }
    return original(packet)
  })
  expect(await f.watcher.stopAll(confirmation.confirmationId)).toMatchObject({ status: 'ok', results: [{ target: started.target, status: expect.stringMatching(/stopped|requested/u) }] })
  expect(await f.socket.watcherRead({ master: f.control.watcherRecords.copy().current!, call: { name: 'read_operation', input: { operationId: stopId! } } })).toMatchObject({ status: 'ok', receipt: { operationId: stopId, deliveryState: 'accepted' } })
  expect(f.watcher.state().requests.find(item => item.id === f.requestId)?.state).toBe('stopped')
})

it('reconciles a remote Stop all after its acknowledgement is lost without sending it again', async () => {
  const f = await master(), started = await f.call('start_thread', f.start())
  if (started.status !== 'ok') throw new Error('start-refused')
  const confirmation = f.watcher.prepareStopAll()
  if (confirmation.status !== 'ok') throw new Error('stop-preview-refused')
  const original = f.socket.watcherControl.bind(f.socket)
  let stopId: string | undefined
  const writes = vi.spyOn(f.socket, 'watcherControl').mockImplementation(async packet => {
    const reply = await original(packet)
    if (packet.call.name === 'stop_thread') {
      stopId = packet.operation.id
      throw new Error('Synthetic lost stop acknowledgement')
    }
    return reply
  })
  expect(await f.watcher.stopAll(confirmation.confirmationId)).toMatchObject({ status: 'ok', results: [{ target: started.target, status: 'uncertain' }] })
  await (f.watcher as unknown as { reconcileRemote(hostId: string): Promise<void> }).reconcileRemote(started.target.hostId)
  await vi.waitFor(() => expect(f.control.watcherRecords.copy().operations.find(item => item.id === stopId)?.deliveryState).toBe('accepted'))
  expect(writes).toHaveBeenCalledTimes(1)
})

it('releases an uncertain remote Stop all so an exact absent receipt can settle it', async () => {
  const f = await master(), started = await f.call('start_thread', f.start())
  if (started.status !== 'ok') throw new Error('start-refused')
  const confirmation = f.watcher.prepareStopAll()
  if (confirmation.status !== 'ok') throw new Error('stop-preview-refused')
  const original = f.socket.watcherControl.bind(f.socket)
  let stopPacket: WatcherHostControl | undefined
  const writes = vi.spyOn(f.socket, 'watcherControl').mockImplementation(async packet => {
    if (packet.call.name === 'stop_thread') {
      stopPacket = packet
      throw new Error('Synthetic unconfirmed transmission')
    }
    return original(packet)
  })
  expect(await f.watcher.stopAll(confirmation.confirmationId)).toMatchObject({ status: 'ok', results: [{ target: started.target, status: 'uncertain' }] })
  await (f.watcher as unknown as { reconcileRemote(hostId: string): Promise<void> }).reconcileRemote(started.target.hostId)
  await vi.waitFor(() => expect(f.control.watcherRecords.copy().operations.find(item => item.id === stopPacket!.operation.id)).toMatchObject({ deliveryState: 'failed', refusalCode: 'OPERATION_NOT_RECORDED' }))
  expect(await original(stopPacket!)).toMatchObject({ status: 'refused', code: 'OPERATION_NOT_RECORDED' })
  expect(writes).toHaveBeenCalledTimes(1)
})

it.each(['queued', 'dispatching'])('rechecks a revoked phone after remote Stop all %s persistence', async phase => {
  const f = await master(), started = await f.call('start_thread', f.start())
  if (started.status !== 'ok') throw new Error('start-refused')
  const phone = new WatcherPhoneService(f.control, f.watcher), pairing = new PairedClients(f.workspace.root)
  await pairing.load()
  const server = await startSocketServer({ service: new LocalHostService({ control: f.control, watcherPhone: phone }), pairing, admin: false })
  cleanups.push(() => server.close())
  const paired = await pairing.redeem(pairing.issuePairingCode().code, 'Synthetic phone')
  const peer = await rawPeer(server.descriptor.port, pairing.signSession(paired.clientId, Date.now()))
  cleanups.push(async () => peer.frames.close())
  await peer.call('hello', { op: 'hello', accepts: ['watcher-phone', 'watcher-phone-stop-all'] })
  const preview = await peer.call('preview', { op: 'watcher-phone-prepare-stop-all' })
  const held = heldOperation(), original = f.control.watcherRecords.update.bind(f.control.watcherRecords)
  let paused = false
  vi.spyOn(f.control.watcherRecords, 'update').mockImplementation(async update => {
    await original(update)
    if (!paused && f.control.watcherRecords.copy().operations.some(operation => operation.action === 'stop' && operation.deliveryState === phase)) {
      paused = true; await held.wait()
    }
  })
  const writes = vi.spyOn(f.socket, 'watcherControl')
  const stopping = peer.call('stop', { op: 'watcher-phone-stop-all', confirmationId: (preview.result as { confirmationId: string }).confirmationId })
  try { await held.entered; await pairing.revoke(paired.clientId) } finally { held.release() }
  // Revocation may lose the phone's reply; the owning host must still receive no stop.
  await stopping.catch(() => undefined)
  expect(writes).not.toHaveBeenCalled()
  expect((await remote.native.snapshot()).threads.find(thread => thread.title === 'Synthetic remote worker')?.status).toBe('running')
})

it('refuses closed remote entry points with the same code as local tools and no coordinator effects', async () => {
  const f = await master(), original = f.socket.watcherControl.bind(f.socket)
  let packet: WatcherHostControl | undefined
  vi.spyOn(f.socket, 'watcherControl').mockImplementation(async request => { packet = request; return original(request) })
  expect((await f.call('start_thread', f.start())).status).toBe('ok')
  const state = f.watcher.state(), guard = vi.fn(), update = vi.spyOn(f.control.watcherRecords, 'update')
  f.watcher.close()
  expect(await f.watcher.admitRemote(packet!, f.pairing.clientId, guard)).toMatchObject({ code: 'NOT_CURRENT_WATCHER' })
  expect(await f.watcher.readRemote({ master: packet!.master }, f.pairing.clientId)).toMatchObject({ code: 'NOT_CURRENT_WATCHER' })
  expect(await f.call('list_threads', {})).toMatchObject({ code: 'NOT_CURRENT_WATCHER' })
  expect(f.watcher.prepareStopAll()).toMatchObject({ code: 'NOT_CURRENT_WATCHER' })
  expect(guard).not.toHaveBeenCalled(); expect(update).not.toHaveBeenCalled()
  expect(f.watcher.state().receipts).toEqual(state.receipts)
})

it('refuses a remote mutation before transmission when the master closes during dispatch persistence', async () => {
  const f = await master(), gate = heldOperation(), writes = vi.spyOn(f.socket, 'watcherControl')
  const update = f.control.watcherRecords.update.bind(f.control.watcherRecords)
  let held = false
  vi.spyOn(f.control.watcherRecords, 'update').mockImplementation(async mutator => {
    const result = await update(mutator)
    if (!held && f.watcher.state().receipts.some(item => item.deliveryState === 'dispatching' && item.target.hostId === f.pairing.hostId)) {
      held = true; await gate.wait()
    }
    return result
  })
  const input = f.start(), start = f.call('start_thread', input)
  try {
    await gate.entered; f.watcher.close(); gate.release()
    expect(await start).toMatchObject({ code: 'NOT_CURRENT_WATCHER', receipt: { deliveryState: 'failed' } })
    expect(writes).not.toHaveBeenCalled(); expect(f.watcher.startsInFlight()).toBe(0)
    expect(f.watcher.state().requests[0]!.participants[0]).toMatchObject({ state: 'relinquished', promptCount: 1 })
    expect(await f.call('start_thread', input)).toMatchObject({ code: 'NOT_CURRENT_WATCHER' })
    expect(f.watcher.state().requests[0]!.participants[0]!.promptCount).toBe(1)
  } finally { gate.release(); await start }
})

it('attributes returning paired evidence to its host, queues news after user work and withdraws it on Stop', async () => {
  const clock = new ManualScheduler()
  const f = await master(undefined, false, undefined, undefined, clock), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start-refused')
  let checks: 'failed' | 'passed' = 'failed'
  // The synthetic evidence belongs to a PR the owning roster still links. The router reads the host's state through its
  // view, and some readers through its shell, so both carry the link.
  const linkedOf = (read: () => AgentState) => (): AgentState => {
    const state = read()
    return { ...state, host: { ...state.host, threads: state.host.threads.map(thread => thread.id !== first.target.threadId ? thread
      : { ...thread, pullRequests: [{ url: 'https://github.com/synthetic/project/pull/5', number: 5, title: 'Synthetic PR',
        state: 'open' as const, draft: false, source: 'linked' as const, linkedAt: new Date(clock.now()).toISOString() }] }) } }
  }
  // Read the originals before spying: a spy is installed before its implementation's arguments are evaluated.
  const linkedShell = linkedOf(f.socket.shell.bind(f.socket)), linkedView = linkedOf(f.socket.view.bind(f.socket))
  vi.spyOn(f.socket, 'shell').mockImplementation(linkedShell)
  vi.spyOn(f.socket, 'view').mockImplementation(linkedView)
  const original = f.socket.watcherRead.bind(f.socket)
  vi.spyOn(f.socket, 'watcherRead').mockImplementation(async packet => {
    const result = await original(packet)
    if (packet.call) return result
    const projection = result as WatcherHostProjection
    return { ...projection, evidence: [...projection.evidence, { id: 'synthetic-host-fact', target: first.target,
      source: 'github', observedAt: new Date(clock.now()).toISOString(), freshness: 'fresh', availability: 'available',
      fact: checks === 'failed' ? 'checks-failed' : 'checks-passed', checksState: checks,
      headId: 'synthetic-head', url: 'https://github.com/synthetic/project/pull/5' }] }
  })
  await f.control.commandShell({ type: 'queue-followup', threadId: f.id, draftId: randomUUID(), text: 'Synthetic user continuation' })
  const occurrences: string[] = []
  for (const state of ['failed', 'passed', 'failed'] as const) {
    checks = state; f.router.replace(f.connection)
    await vi.waitFor(() => {
      const facts = f.watcher.state().watchedThreads.find(item => item.target.threadId === first.target.threadId)!.evidence ?? []
      const fact = facts.find(item => item.source === 'github' && item.checksState === state)!
      expect(fact).toBeDefined()
      const event = f.watcher.state().news?.find(item => item.kind === 'evidence-changed' && item.evidenceIds?.includes(fact.id))
      expect(event).toMatchObject({ target: first.target, requestId: f.watcher.state().standingWatches!.find(watch => watch.target.threadId === first.target.threadId)!.id })
      expect(occurrences).not.toContain(event!.id)
    }, { timeout: 15_000 })
    const event = f.watcher.state().news!.find(item => item.kind === 'evidence-changed' && item.target.threadId === first.target.threadId)!
    occurrences.push(event.id)
    await clock.advance(SHORT_BATCH.maxMs, async () => { await f.watcher.wakes.drained(); await f.control.followupsSettled() })
    await vi.waitFor(() => expect(storedFollowups(f.control).filter(item => item.threadId === f.id).at(-1)?.wakeUp).toBe(true), { timeout: 15_000 })
    expect(storedFollowups(f.control).filter(item => item.threadId === f.id)[0]!.text).toBe('Synthetic user continuation')
    // The user's follow-up shows; Sotto's wake-up for Watcher behind it does not.
    expect(f.control.shell().followups!.filter(item => item.threadId === f.id).map(item => item.text)).toEqual(['Synthetic user continuation'])
  }
  expect(new Set(occurrences).size).toBe(3)
  expect(await f.call('stop_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target })).toMatchObject({ status: 'ok' })
  expect(await f.watcher.unwatchThread({ target: first.target })).toMatchObject({ status: 'ok' })
  checks = 'passed'; f.router.replace(f.connection)
  await vi.waitFor(() => expect(f.watcher.state().news?.some(item => item.target.threadId === first.target.threadId)).toBe(false))
  await vi.waitFor(() => expect(storedFollowups(f.control).some(item => item.threadId === f.id && item.wakeUp)).toBe(false))
  expect(f.control.shell().followups!.find(item => item.threadId === f.id)?.text).toBe('Synthetic user continuation')
  expect(f.watcher.state().watchedThreads.find(item => item.target.threadId === first.target.threadId)!.participation[0]).toMatchObject({ automationStopped: true, promptCount: 1 })
  expect((await remote.native.snapshot()).threads.find(item => item.title === 'Synthetic remote worker')!.messages.filter(item => item.role === 'user')).toHaveLength(1)
  expect(f.workspace.adapters.codex.commands.filter(item => item.type === 'answer')).toHaveLength(0)
}, 60_000)


it('resets paired quiet progress when an owning-host plan step completes without changing its shell summary', async () => {
  const f = await master(), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start-refused')
  const nativeId = (await remote.native.snapshot()).threads.find(item => item.title === 'Synthetic remote worker')!.id
  const plan = { id: 'synthetic-plan', turnId: 'synthetic-progress-turn', kind: 'plan' as const, status: 'running' as const, sequence: 0, title: 'Synthetic plan',
    steps: [{ text: 'Synthetic step', status: 'running' as 'running' | 'completed' }] }
  remote.native.event({ type: 'stream', threadId: nativeId, messageId: 'synthetic-progress', text: '', status: 'running', activities: [plan] })
  await f.socket.command({ type: 'refresh', provider: 'codex' })
  const observationKey = JSON.stringify([first.target.hostId, first.target.threadId])
  await vi.waitFor(() => expect(f.watcher.wakes.observations.has(observationKey)).toBe(true))
  await f.call('read_operation', { operationId: first.receipt.operationId })
  const before = f.watcher.wakes.observations.get(observationKey)!.lastProgressAt
  const shell = f.socket.shell().host.threads.find(item => item.id === first.target.threadId)!
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 19 * 60_000)
  try {
    plan.steps[0]!.status = 'completed'
    remote.native.event({ type: 'stream', threadId: nativeId, messageId: 'synthetic-progress', text: '', status: 'running', activities: [plan] })
    await f.socket.command({ type: 'refresh', provider: 'codex' })
    expect(f.socket.shell().host.threads.find(item => item.id === first.target.threadId)!.summary).toEqual(shell.summary)
    await vi.waitFor(() => expect(f.watcher.wakes.observations.get(observationKey)!.lastProgressAt).not.toBe(before), { timeout: 5_000 })
  } finally { clock.mockRestore() }
}, 60_000)


it.each(['stopped', 'closed'] as const)('fences a request %s during remote dispatch persistence before the wire', async state => {
  const f = await master(), gate = heldOperation(), writes = vi.spyOn(f.socket, 'watcherControl')
  const update = f.control.watcherRecords.update.bind(f.control.watcherRecords)
  let held = false
  vi.spyOn(f.control.watcherRecords, 'update').mockImplementation(async mutator => {
    const result = await update(mutator)
    if (!held && f.watcher.state().receipts.some(item => item.deliveryState === 'dispatching' && item.target.hostId === f.pairing.hostId)) {
      held = true; await gate.wait()
    }
    return result
  })
  const input = f.start(), start = f.call('start_thread', input)
  try {
    await gate.entered
    if (state === 'stopped') await f.control.commandShell({ type: 'interrupt', threadId: f.id })
    else await update(record => { const request = record.requests.find(item => item.id === f.requestId)!; request.state = 'closed'; request.closedAt = new Date().toISOString() })
    expect(f.watcher.state().requests.find(item => item.id === f.requestId)?.state).toBe(state)
    gate.release()
    expect(await start).toMatchObject({ code: 'REQUEST_NOT_ACTIVE', receipt: { deliveryState: 'failed' } })
    expect(writes).not.toHaveBeenCalled(); expect(f.watcher.startsInFlight()).toBe(0)
    expect((await remote.native.snapshot()).threads.some(item => item.title === input.title)).toBe(false)
    expect(await f.call('start_thread', input)).toMatchObject({ code: 'REQUEST_NOT_ACTIVE', receipt: { deliveryState: 'failed' } })
  } finally { gate.release(); await start }
})


it('keeps restored queues paused after retrying another receipt on the same request', async () => {
  const f = await master(), input = f.start(), original = f.socket.watcherControl.bind(f.socket)
  let packet: WatcherHostControl | undefined
  vi.spyOn(f.socket, 'watcherControl').mockImplementation(async request => { if (request.call.name === 'start_thread') packet = request; return original(request) })
  const first = await f.call('start_thread', input)
  if (first.status !== 'ok') throw new Error('start-refused')
  const queued = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'queue', text: 'Synthetic restored machine queue' })
  expect(queued).toMatchObject({ status: 'ok', receipt: { deliveryState: 'queued' } })
  const nativeId = (await remote.native.snapshot()).threads.find(item => item.title === input.title)!.id
  await f.socket.close(); await remote.host.close()
  remote.host = await startFixtureHeadlessHost({ dataDirectory: remote.root, port: 0, providers: { codex: remote.native } })
  remote.url = 'http://127.0.0.1:' + remote.host.descriptor!.port
  const socket = new SocketHostService({ url: remote.url, token: f.pairing.token, watcherEnabled: true }); remote.clients.push(socket)
  await socket.connect(); await socket.command({ type: 'connect', provider: 'codex' })
  expect(remote.host.service.state().followups?.some(item => item.threadId === first.target.threadId && item.status === 'queued')).toBe(true)
  expect(await socket.watcherControl(packet!)).toMatchObject({ receipt: { operationId: first.receipt.operationId } })
  remote.native.event({ type: 'ready', threadId: nativeId, text: 'Synthetic completion after restart' })
  await socket.command({ type: 'refresh', provider: 'codex' })
  await vi.waitFor(() => expect(remote.host.service.state().followups?.find(item => item.threadId === first.target.threadId)?.status).toBe('paused'))
  // The start's first turn was running when the host closed, so the host resumes it with its restart note once that turn
  // ends, whenever it recorded the turn before closing (ADR-0076). That note is the host's own; the restored queue's
  // prompt must not go, so the only other prompt the thread has had is its first.
  const prompts = (await remote.native.snapshot()).threads.find(item => item.id === nativeId)!.messages.filter(item => item.role === 'user')
  expect(prompts.filter(item => !isResumeNoteText(item.text))).toHaveLength(1)
  expect(prompts.filter(item => item.text.includes('Synthetic restored machine queue'))).toEqual([])
}, 60_000)


it('keeps operation-specific restart fences when another receipt or a new operation reconnects its request', async () => {
  const workspace = await workspaceFixture(undefined, { history: true })
  const f = await agentControlFixture({ directory: workspace.root, host: workspace.host, credentialOptions: { mode: 'unavailable' },
    control: { historyEnabled: () => true, watcherEnabled: true } })
  let control = f.control
  let worker = new WatcherService({ ordinaryBatch: SHORT_BATCH, directory: f.root, host: workspace.host, control, historyEnabled: () => true, workerHost: true })
  cleanups.push(async () => { worker.close(); await f.dispose(); await workspace.stop(); await workspace.remove() })
  await control.start(); await control.commandShell({ type: 'connect', provider: 'codex' }); await worker.recover()
  const master = { target: { hostId: randomUUID(), threadId: randomUUID() }, projectId: 'synthetic-master-project', provider: 'codex' as const,
    creationOperationId: randomUUID(), createdAt: new Date().toISOString() }
  const request = { id: randomUUID(), watcher: master.target, rootUserMessageId: randomUUID(), createdAt: master.createdAt }
  const target = { hostId: control.hostId()!, threadId: randomUUID() }, clientId = randomUUID()
  const packet = (call: Extract<WatcherHostControl['call'], { name: 'start_thread' | 'send_to_thread' }>): WatcherHostControl => ({ master, request, call,
    ceiling: 'approval-required', operation: { id: randomUUID(), requestId: request.id, retryKey: call.input.retryKey,
      digest: createHash('sha256').update(JSON.stringify([call.name, watcherToolSchemas[call.name].input.parse(call.input)])).digest('hex'), action: call.name === 'start_thread' ? 'start' : 'send', target,
      generation: 0, deliveryState: 'queued', delivery: call.name === 'start_thread' ? 'now' : call.input.delivery, createdAt: request.createdAt, updatedAt: request.createdAt,
      receiptId: randomUUID(), cardId: randomUUID(), draftId: randomUUID(), messageId: randomUUID(), anchorMessageId: request.rootUserMessageId,
      ...call.name === 'start_thread' ? { creationReceiptId: randomUUID(), firstPromptReceiptId: randomUUID() } : {} } })
  const snapshot = control.watcherSnapshot()
  const start = packet({ name: 'start_thread', input: { requestId: request.id, retryKey: randomUUID(), project: { hostId: target.hostId, projectId: snapshot.projects.find(item => item.providerId === 'codex')!.id },
    modelId: snapshot.models.find(item => item.providerId === 'codex' && item.ready)!.id, title: 'Synthetic owned worker', firstPrompt: 'Synthetic first machine prompt', workingCopy: { kind: 'shared' } } })
  watcherHostControlSchema.parse(start)
  const started = await worker.admitRemote(start, clientId, () => undefined) as { status: string; code?: string }
  expect(started.status, started.code).toBe('ok')
  const queued = packet({ name: 'send_to_thread', input: { requestId: request.id, retryKey: randomUUID(), target, text: 'Synthetic saved queue', delivery: 'queue' } })
  expect(await worker.admitRemote(queued, clientId, () => undefined)).toMatchObject({ status: 'ok', receipt: { deliveryState: 'queued' } })
  worker.close(); control.dispose(); await control.closed()
  control = f.create()
  worker = new WatcherService({ ordinaryBatch: SHORT_BATCH, directory: f.root, host: workspace.host, control, historyEnabled: () => true, workerHost: true })
  await control.start(); await control.commandShell({ type: 'connect', provider: 'codex' }); await worker.recover()
  const code = (id: string) => { try { worker.guardOperation(id); return undefined } catch (error) { return (error as { result?: { code: string } }).result?.code } }
  expect(control.watcherRecords.copy().operations.find(item => item.id === queued.operation.id)?.deliveryState).toBe('queued')
  expect(code(queued.operation.id)).toBe('HOST_DISCONNECTED')
  expect(await worker.admitRemote(start, clientId, () => undefined)).toMatchObject({ receipt: { operationId: start.operation.id } })
  expect(code(queued.operation.id)).toBe('HOST_DISCONNECTED')
  if (queued.call.name !== 'send_to_thread') throw new Error('Synthetic queue packet mismatch')
  const fresh = packet({ name: 'send_to_thread', input: { ...queued.call.input, retryKey: randomUUID() } })
  expect(await worker.admitRemote(fresh, clientId, () => undefined)).toMatchObject({ status: 'ok' })
  expect(code(fresh.operation.id)).toBeUndefined()
  expect(code(queued.operation.id)).toBe('HOST_DISCONNECTED')
})


it.each([
  { desktop: 'full-access', host: 'approval-required', answers: true, expected: 'full-access' },
  { desktop: 'approval-required', host: 'full-access', answers: true, expected: 'approval-required' },
  { desktop: 'full-access', host: 'full-access', answers: false, expected: 'approval-required' },
] as const)('starts on this computer\'s $desktop over the host\'s own $host, held to asking unless this computer may answer there ($answers)', async defaults => {
  const f = await master()
  if (defaults.answers) await allowAnswers(f, true)
  await f.control.commandShell({ type: 'configure', patch: { newThreadRuntimeMode: defaults.desktop } })
  await remote.host.service.command({ type: 'configure', patch: { newThreadRuntimeMode: defaults.host } }, desktopWindowClient())
  const first = await f.call('start_thread', f.start())
  expect(first.status, first.status === 'refused' ? first.code : undefined).toBe('ok')
  expect(first).toMatchObject({ effectiveChoices: { permission: { kind: 'runtime', mode: defaults.expected } } })
  if (first.status !== 'ok') throw new Error('start-refused')
  await expect.poll(() => f.socket.shell().host.threads.find(item => item.id === first.target.threadId)?.runtimeMode).toBe(defaults.expected)
})


it.each(['list_projects', 'list_threads'] as const)('applies the explicit local host filter to %s while keeping the aggregate available', async name => {
  const f = await master()
  expect(await f.call('start_thread', f.start())).toMatchObject({ status: 'ok' })
  const aggregate = await f.call(name, {})
  if (aggregate.status !== 'ok') throw new Error('list-refused')
  const all = 'projects' in aggregate ? aggregate.projects : aggregate.rows
  expect(all.some(item => item.target.hostId === f.pairing.hostId)).toBe(true)
  const local = await f.call(name, { hostId: f.control.hostId()! })
  if (local.status !== 'ok') throw new Error('list-refused')
  const rows = 'projects' in local ? local.projects : local.rows
  expect(rows.every(item => item.target.hostId === f.control.hostId())).toBe(true)
  expect(rows.some(item => item.target.hostId === f.pairing.hostId)).toBe(false)
})

it.each(['retention', 'project filter', 'settlement', 'protection', 'queue preservation'] as const)('keeps paired identities separate for %s when local IDs collide', async check => {
  const f = await master()
  const started = await f.call('start_thread', f.start())
  if (started.status !== 'ok') throw new Error('Synthetic remote creation was refused')
  // The paired host's new thread reaches this computer's copy of the host a moment after the start returns.
  await expect.poll(() => f.socket.shell().host.threads.some(thread => thread.id === started.target.threadId)).toBe(true)
  const hostId = f.control.hostId()!, local = f.control.watcherSnapshot()
  const twin = { ...f.socket.shell().host.threads.find(thread => thread.id === started.target.threadId)!, hostId,
    title: 'Local identity twin', status: 'idle' as const, messages: [], requests: [] }
  const project = { ...f.project, hostId, title: 'Local reserved twin', path: join(f.root, 'watcher', 'workspace'), workspaceSettledAt: new Date().toISOString() }
  vi.spyOn(f.control, 'watcherSnapshot').mockReturnValue({ ...local, threads: [...local.threads, twin], projects: [...local.projects, project] })
  const shell = f.control.shell()
  vi.spyOn(f.control, 'shell').mockReturnValue({ ...shell, host: { ...shell.host, projects: [...shell.host.projects, project] } })
  if (check === 'queue preservation') {
    await f.control.watcherRecords.update(record => { record.requests.find(request => request.id === f.requestId)!.participants[0]!.automationStopped = true })
    expect(f.watcher.preserveUserQueue(twin.id)).toBe(false)
    return
  }
  if (check === 'retention') {
    expect(f.watcher.watchedThreadIds()).not.toContain(twin.id)
    return
  }
  const list = await f.call('list_threads', check === 'project filter' ? { project: { hostId, projectId: f.project.id } }
    : check === 'settlement' ? { includeSettled: false } : {})
  if (list.status !== 'ok') throw new Error('Synthetic catalog read was refused')
  if (check === 'project filter') expect(list.rows.map(row => row.target)).toEqual([{ hostId, threadId: twin.id }])
  if (check === 'settlement') {
    expect(list.rows.map(row => row.target)).toContainEqual(started.target)
    expect(list.rows.map(row => row.target)).not.toContainEqual({ hostId, threadId: twin.id })
  }
  if (check === 'protection') {
    // A slim row, the default (#1191), says protected only when it is.
    const row = list.rows.find(item => item.target.hostId === started.target.hostId && item.target.threadId === twin.id)
    expect(row).toBeDefined(); expect(row?.protected).toBeFalsy()
  }
})

it.each([
  { desired: 'high', expected: 'high' },
  { desired: 'thorough', expected: 'max' },
])("freezes this computer's $desired effort before hashing and preserves the omitted call on retry", async ({ desired, expected }) => {
  const f = await master()
  if (desired === 'thorough') {
    f.workspace.adapters.codex.state.models[0]!.reasoningEfforts = ['brief', 'thorough']
    await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  }
  await f.control.commandShell({ type: 'configure', patch: { newThreadModelId: f.control.shell().host.models[0]!.id, newThreadReasoningEffort: desired, newThreadRuntimeMode: 'full-access' } })
  await remote.host.service.command({ type: 'configure', patch: { newThreadReasoningEffort: 'low', newThreadRuntimeMode: 'approval-required' } }, desktopWindowClient())
  await vi.waitFor(() => expect(f.socket.shell().configuration.newThreadReasoningEffort).toBe('low'))
  const wire = vi.spyOn(f.socket, 'watcherControl'), input = f.start()
  const first = await f.call('start_thread', input)
  expect(first, JSON.stringify(first)).toMatchObject({ status: 'ok', effectiveChoices: { reasoningEffort: expected, permission: { kind: 'runtime', mode: 'approval-required' } } })
  if (first.status !== 'ok') throw new Error('start-refused')
  const packet = wire.mock.calls[0]![0]
  expect(packet.call.input).toMatchObject({ reasoningEffort: expected, permission: { kind: 'runtime', mode: 'approval-required' } })
  expect(packet.operation.digest).toBe(createHash('sha256').update(JSON.stringify([packet.call.name, packet.call.input])).digest('hex'))
  await f.control.commandShell({ type: 'configure', patch: { newThreadReasoningEffort: 'low', newThreadRuntimeMode: 'approval-required' } })
  expect(await f.call('start_thread', input)).toMatchObject({ receipt: { operationId: first.receipt.operationId } })
  expect(wire).toHaveBeenCalledOnce()
  expect(await f.call('start_thread', { ...input, firstPrompt: 'Synthetic changed retry' })).toMatchObject({ code: 'RETRY_KEY_CONFLICT' })
  const receipt = await f.socket.watcherControl(packet)
  expect(receipt).toMatchObject({ receipt: { operationId: first.receipt.operationId } })
  expect(remote.host.service.state().host.threads.filter(thread => thread.title === input.title)).toHaveLength(1)
  await expect.poll(() => f.socket.shell().host.threads.find(thread => thread.id === first.target.threadId)?.reasoningEffort).toBe(expected)
})

it('uses a fresh scoped connection for an admitted queue without renewing a restart fence', async () => {
  const native = await codexFixture(undefined, false); cleanups.push(native.cleanup)
  const f = await master(native.adapter), input = f.start(), first = await f.call('start_thread', input)
  if (first.status !== 'ok') throw new Error('start-refused')
  await vi.waitFor(() => expect(f.socket.shell().host.threads.some(thread => thread.id === first.target.threadId)).toBe(true))
  const queued = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, text: 'Synthetic reconnect queue', delivery: 'queue' })
  expect(queued, JSON.stringify(queued)).toMatchObject({ status: 'ok', receipt: { deliveryState: 'queued' } })
  const codexId = (await native.driver.requests()).findLast(item => item.method === 'turn/start')!.params!.threadId as string
  const aliases = JSON.parse(await readFile(join(native.root, 'codex-threads.json'), 'utf8')) as Record<string, { codexThreadId: string }>
  const nativeId = Object.entries(aliases).find(([, value]) => value.codexThreadId === codexId)![0]
  await f.socket.close()
  const socket = new SocketHostService({ url: remote.url, token: f.pairing.token, watcherEnabled: true }); remote.clients.push(socket)
  await socket.connect()
  await socket.watcherRead({ master: f.control.watcherRecords.copy().current! })
  const worker = (remote.host.service as unknown as { options: { watcher: WatcherService } }).options.watcher
  expect(() => worker.guardOperation(queued.receipt!.operationId)).not.toThrow()
  await native.script({ holdReply: 'turn/start', suppressNotifications: true })
  const readReceipt = () => socket.watcherRead({ master: f.control.watcherRecords.copy().current!,
    call: { name: 'read_operation', input: { operationId: queued.receipt!.operationId } } })
  const identity = { operationId: queued.receipt!.operationId, requestId: f.requestId, target: first.target }
  let releaseAction: string | undefined
  const releaseAck = async () => {
    releaseAction ??= await native.action(nativeId, { type: 'release-reply', method: 'turn/start' })
    await expect.poll(() => native.acted(releaseAction!)).toBe(true)
  }
  try {
    await native.driver.completeTurn(nativeId, 'Synthetic reconnect completion')
    await socket.command({ type: 'refresh', provider: 'codex' })
    await vi.waitFor(async () => expect((await native.driver.requests()).filter(item => item.method === 'turn/start')).toHaveLength(2))
    // The native journal proves arrival before acknowledgement. Acceptance belongs to the owning receipt.
    expect(await readReceipt()).toMatchObject({ receipt: { ...identity, deliveryState: 'dispatching' } })
    await releaseAck()
    await expect.poll(readReceipt).toMatchObject({ receipt: { ...identity, deliveryState: 'accepted' } })
    await vi.waitFor(() => expect((worker as unknown as { remoteGuards: Map<string, unknown> }).remoteGuards.size).toBe(0))
    const requests = await native.driver.requests()
    expect(requests.filter(item => item.method === 'turn/start')).toHaveLength(2)
    expect(requests.filter(item => item.method === 'request/answer')).toHaveLength(0)
  } finally {
    await releaseAck()
  }
})

it('refunds only an exact fenced absence and rejects a late packet for that operation', async () => {
  const f = await master(), original = f.socket.watcherControl.bind(f.socket)
  let packet: WatcherHostControl | undefined
  vi.spyOn(f.socket, 'watcherControl').mockImplementation(async input => { packet = input; throw new Error('synthetic-before-admission') })
  expect(await f.call('start_thread', f.start())).toMatchObject({ code: 'DELIVERY_UNCERTAIN' })
  expect(f.watcher.startsInFlight()).toBe(1)
  await (f.watcher as unknown as { reconcileRemote(): Promise<void> }).reconcileRemote()
  expect(f.control.watcherRecords.copy().operations.find(item => item.id === packet!.operation.id)).toMatchObject({ deliveryState: 'failed', refusalCode: 'OPERATION_NOT_RECORDED' })
  expect(f.watcher.startsInFlight()).toBe(0)
  expect(f.control.watcherRecords.copy().requests[0]!.participants[0]!.promptCount).toBe(0)
  expect(await original(packet!)).toMatchObject({ code: 'OPERATION_NOT_RECORDED' })
  expect(remote.host.service.state().host.threads.some(thread => thread.title === 'Synthetic remote worker')).toBe(false)
  await f.socket.close(); await remote.host.close()
  remote.host = await startFixtureHeadlessHost({ dataDirectory: remote.root, port: 0, providers: { codex: remote.native } })
  remote.url = 'http://127.0.0.1:' + remote.host.descriptor!.port
  const socket = new SocketHostService({ url: remote.url, token: f.pairing.token, watcherEnabled: true }); remote.clients.push(socket)
  await socket.connect()
  expect(await socket.watcherControl(packet!)).toMatchObject({ code: 'OPERATION_NOT_RECORDED' })
})

it('hands a replaced Watcher’s threads on a host that lists watcher-new-owner to the new one, which reads and stops them there (#1325, #1735)', async () => {
  const f = await master(), original = f.socket.watcherControl.bind(f.socket), read = f.socket.watcherRead.bind(f.socket)
  // The host admits the start and its reply is lost, and no read reaches the host until Watcher has been replaced.
  let packet: WatcherHostControl | undefined
  vi.spyOn(f.socket, 'watcherControl').mockImplementation(async input => { packet = input; await original(input); throw new Error('synthetic-lost-reply') })
  const reads = vi.spyOn(f.socket, 'watcherRead').mockRejectedValue(new Error('synthetic-read-held'))
  expect(await f.call('start_thread', f.start())).toMatchObject({ code: 'DELIVERY_UNCERTAIN' })
  const binding = f.workspace.registry.byThread(f.id)!
  const native = f.workspace.adapters.codex.state.threads.find(thread => thread.id === binding.sessionId)!
  native.status = 'idle'; native.lastTurn = { id: randomUUID(), status: 'completed' }; f.workspace.adapters.codex.emit()
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  await f.control.commandShell({ type: 'connect', provider: 'claude' })
  const claude = f.control.watcherSnapshot().models.find(item => item.providerId === 'claude' && item.ready)!
  // The host hears of the thread's standing watch under the Watcher that started it.
  const last = f.watcher.state().current!
  reads.mockImplementation(read)
  await vi.waitFor(async () => {
    await (f.watcher as unknown as { reconcileRemote(): Promise<void> }).reconcileRemote()
    expect((await read({ master: last, adopt: true }) as WatcherHostProjection).standingWatches?.map(watch => watch.target)).toContainEqual(packet!.operation.target)
  })
  reads.mockRejectedValue(new Error('synthetic-read-held'))
  // Its thread there may still be working, and nothing of that holds the change any more.
  expect(f.control.watcherRecords.copy().reservations.some(item => item.target.hostId === f.pairing.hostId)).toBe(true)
  expect(await f.watcher.open({ provider: 'claude', modelId: claude.id })).toMatchObject({ status: 'ok', state: { current: { provider: 'claude' } } })
  expect(f.watcher.state().history.at(-1)!.target.threadId).toBe(f.id)
  // The host can take the last Watcher's requests over, so the new Watcher's note names nothing it cannot stop.
  expect(f.watcher.state().carried).toBeUndefined()
  // A bare read that asks the host to move them moves the standing watch of the thread it started too, in the same write,
  // so nothing queued for it is refused in between for an older watch.
  const current = f.watcher.state().current!
  const bare = await read({ master: current, adopt: true }) as WatcherHostProjection
  expect(bare.requests.find(request => request.id === packet!.request.id)?.watcher).toEqual(current.target)
  expect(bare.standingWatches?.map(watch => watch.target)).toContainEqual(packet!.operation.target)
  // Every read now asks the host to move them first, and the start is read under the new Watcher.
  reads.mockImplementation(read)
  await (f.watcher as unknown as { reconcileRemote(): Promise<void> }).reconcileRemote()
  expect(reads.mock.calls.every(([request]) => request.adopt === true)).toBe(true)
  expect(f.control.watcherRecords.copy().operations.find(item => item.id === packet!.operation.id)!.deliveryState).toBe('accepted')
  // The host now keeps that request under the new Watcher: its projection for the new one lists it.
  const projection = await read({ master: current, adopt: true }) as WatcherHostProjection
  expect(projection.requests.find(request => request.id === packet!.request.id)?.watcher).toEqual(current.target)
  // A start the last Watcher made under the same turn budget, still on its way at the replacement, reaches the host under
  // the new Watcher with that budget, which moved with the request, so it is taken rather than refused as another's.
  expect(packet!.operation.promptTurnId).toBeDefined()
  const lateInput = { ...packet!.call.input, retryKey: randomUUID(), title: 'Synthetic late worker' }
  const late = { ...packet!, master: current, request: { ...packet!.request, watcher: current.target },
    operation: { ...packet!.operation, id: randomUUID(), retryKey: lateInput.retryKey, receiptId: randomUUID(), cardId: randomUUID(), creationReceiptId: randomUUID(), firstPromptReceiptId: randomUUID(),
      draftId: randomUUID(), messageId: randomUUID(), digest: createHash('sha256').update(JSON.stringify([packet!.call.name, lateInput])).digest('hex') },
    call: { ...packet!.call, input: lateInput } } as WatcherHostControl
  expect(await original(late)).not.toMatchObject({ code: 'RETRY_KEY_CONFLICT' })
  // The last Watcher can no longer direct anything there: its own packet, sent again, is refused as replaced.
  expect(await original({ ...packet!, operation: { ...packet!.operation, id: randomUUID(), retryKey: randomUUID() } })).toMatchObject({ status: 'refused', code: 'NOT_CURRENT_WATCHER' })
  // Stop all reaches the thread the last Watcher started there, from the new one, but only once the host has answered
  // that it took the request over: a hand-over read that is lost sends nothing.
  vi.mocked(f.socket.watcherControl).mockImplementation(original)
  const controls = vi.mocked(f.socket.watcherControl).mock.calls.length
  reads.mockImplementation(async request => request.adopt && !request.standingWatches && !request.call ? Promise.reject(new Error('synthetic-lost-hand-over')) : read(request))
  expect(await f.watcher.invoke(current.target.threadId, 'stop_thread', { requestId: packet!.request.id, retryKey: randomUUID(), target: packet!.operation.target }))
    .toMatchObject({ status: 'refused', code: 'TARGET_CHANGED' })
  expect(vi.mocked(f.socket.watcherControl).mock.calls.length).toBe(controls)
  expect(f.control.watcherRecords.copy().operations.filter(item => item.action === 'stop').map(item => [item.deliveryState, item.refusalCode])).toEqual([['failed', 'TARGET_CHANGED']])
  reads.mockImplementation(read)
  const preview = f.watcher.prepareStopAll()
  if (preview.status !== 'ok') throw new Error('preview refused')
  expect(preview.targets).toContainEqual(packet!.operation.target)
  const stopped = await f.watcher.stopAll(preview.confirmationId)
  expect(stopped).toMatchObject({ status: 'ok', results: [{ target: packet!.operation.target, status: expect.stringMatching(/^(stopped|requested)$/u) }] })
  expect(f.control.watcherRecords.copy().operations.filter(item => item.action === 'stop').map(item => [item.deliveryState, item.refusalCode])).toEqual([['failed', 'TARGET_CHANGED'], ['accepted', undefined]])
})

it('starts a new Watcher beside a thread on an older host, says it cannot stop it there, and reads its start under the last Watcher (#1325, #1735)', async () => {
  vi.spyOn(SocketHostService.prototype, 'supportsWatcherNewOwner', 'get').mockReturnValue(false)
  const f = await master(), read = f.socket.watcherRead.bind(f.socket)
  const reads = vi.spyOn(f.socket, 'watcherRead').mockRejectedValue(new Error('synthetic-read-held'))
  const started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  const operationId = started.receipt.operationId
  await f.control.watcherRecords.update(record => { record.operations.find(item => item.id === operationId)!.deliveryState = 'uncertain' })
  const binding = f.workspace.registry.byThread(f.id)!
  const native = f.workspace.adapters.codex.state.threads.find(thread => thread.id === binding.sessionId)!
  native.messages.push({ id: randomUUID(), role: 'assistant', text: 'Started the remote worker.', createdAt: new Date().toISOString() })
  native.status = 'idle'; native.lastTurn = { id: randomUUID(), status: 'completed' }; f.workspace.adapters.codex.emit()
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect(await f.watcher.startNew()).toMatchObject({ status: 'ok' })
  // The new Watcher's note and its handover both say which thread it cannot direct there until that host is updated.
  expect(f.watcher.state().carried).toEqual({ questionClosed: false, moved: 0, unconfirmed: false, draftMoved: false,
    cannotStop: [{ host: 'Synthetic remote', count: 1, titles: ['Synthetic remote worker'] }] })
  const handover = f.watcher.readHandover()
  if (handover.status !== 'ok') throw new Error('handover unreadable')
  expect(handover.text).toContain('That computer runs an older Sotto, so you cannot stop, settle or send to them there until it is updated:')
  expect(handover.text).toContain('- “Synthetic remote worker” on Synthetic remote')
  // That host keeps the start under the Watcher that made it, so it is read under that one, and its receipt comes back.
  reads.mockImplementation(read)
  await (f.watcher as unknown as { reconcileRemote(): Promise<void> }).reconcileRemote()
  expect(reads.mock.calls.some(([request]) => request.adopt !== undefined)).toBe(false)
  expect(f.control.watcherRecords.copy().operations.find(item => item.id === operationId)!.deliveryState).toBe('accepted')
})

it('rechecks the owning stopped request just before a prepared paired provider write', async () => {
  const native = await codexFixture(undefined, false); cleanups.push(native.cleanup)
  const f = await master(native.adapter), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok') throw new Error('start-refused')
  const codexId = (await native.driver.requests()).findLast(item => item.method === 'turn/start')!.params!.threadId as string
  const aliases = JSON.parse(await readFile(join(native.root, 'codex-threads.json'), 'utf8')) as Record<string, { codexThreadId: string }>
  const nativeId = Object.entries(aliases).find(([, value]) => value.codexThreadId === codexId)![0]
  await native.driver.completeTurn(nativeId, 'Synthetic completed turn')
  await vi.waitFor(() => expect(f.socket.shell().host.threads.find(thread => thread.id === first.target.threadId)?.lastTurn?.status).toBe('completed'))
  const gate = heldOperation(), prepare = native.adapter.prepareSkillInput.bind(native.adapter)
  vi.spyOn(native.adapter, 'prepareSkillInput').mockImplementation(async (...args) => { const result = await prepare(...args); if (args[1] === 'Synthetic held stopped send') await gate.wait(); return result })
  const send = f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, delivery: 'now', text: 'Synthetic held stopped send' })
  try {
    await gate.entered
    await f.control.commandShell({ type: 'interrupt', threadId: f.id })
    const worker = (remote.host.service as unknown as { options: { watcher: WatcherService } }).options.watcher
    await vi.waitFor(() => expect(worker.remoteProjection(f.control.watcherRecords.copy().current!, f.pairing.clientId).requests.find(request => request.id === f.requestId)?.state).toBe('stopped'))
    gate.release()
    expect(await send).toMatchObject({ code: 'REQUEST_NOT_ACTIVE' })
    expect((await native.driver.requests()).filter(item => item.method === 'turn/start')).toHaveLength(1)
  } finally { gate.release(); await send }
})

it('reads a paired worker\'s outcome and reply through exact host reads, and an older host\'s as unknown', async () => {
  const f = await master()
  expect(f.router.watcherHosts().hosts()).toEqual([expect.objectContaining({ hostId: f.pairing.hostId, outcomes: true })])
  const input = f.start(), first = await f.call('start_thread', input)
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start-refused')
  const reads = vi.spyOn(f.socket, 'watcherRead')
  const operationId = first.receipt.operationId
  const read = async (id = operationId) => {
    const result = await f.call('read_operation', { operationId: id })
    if (result.status !== 'ok') throw new Error(`read-refused: ${result.code}`)
    return result
  }
  expect(await read()).toMatchObject({ outcome: 'working', reference: { target: first.target } })
  expect(reads.mock.calls.some(([request]) => request.call?.name === 'read_operation' && request.outcomes === true)).toBe(true)
  // The owning host's provider ends the turn its brief began, naming it by that brief's message.
  const native = (await remote.native.snapshot()).threads.find(item => item.title === input.title)!
  const brief = native.messages.find(message => message.role === 'user')!
  remote.native.event({ type: 'ready', threadId: native.id, text: 'Synthetic remote reply',
    activities: markTurnActivity([], { provider: 'codex', turnId: brief.id, status: 'completed' }) })
  await f.socket.command({ type: 'refresh', provider: 'codex' })
  await vi.waitFor(async () => expect(await read()).toMatchObject({ outcome: 'answered', reference: { target: first.target, turnMessageId: brief.id },
    reply: { from: 'worker', text: 'Synthetic remote reply' } }))
  // The desktop keeps the host's outcome as identities only.
  expect(f.control.watcherRecords.copy().operations.find(item => item.id === operationId)).toMatchObject({ outcome: 'answered', turnMessageId: brief.id })
  expect(JSON.stringify(f.control.watcherRecords.copy())).not.toContain('Synthetic remote reply')
  // A host that does not list watcher-outcomes is not asked for them, and its accepted brief reads as unknown.
  vi.spyOn(f.socket, 'supportsWatcherOutcomes', 'get').mockReturnValue(false)
  const second = await f.call('send_to_thread', { requestId: f.requestId, retryKey: randomUUID(), target: first.target, text: 'Synthetic second brief', delivery: 'now' })
  if (second.status !== 'ok') throw new Error(`send-refused: ${second.code}`)
  await vi.waitFor(async () => expect((await read(second.receipt.operationId)).receipt.deliveryState).toBe('accepted'))
  reads.mockClear()
  const older = await read(second.receipt.operationId)
  expect(older).toMatchObject({ outcome: 'unknown', outcomeNote: expect.stringMatching(/does not report outcomes/u) })
  expect(older.reply).toBeUndefined()
  expect(reads.mock.calls.filter(([request]) => request.call?.name === 'read_operation').every(([request]) => request.outcomes === undefined)).toBe(true)
  // Projections never carry outcomes, so a desktop from before them still reads the host.
  const projection = await f.socket.watcherRead({ master: f.watcher.state().current! }) as WatcherHostProjection
  expect(projection.operations.every(item => item.outcome === undefined && item.replyMessageId === undefined)).toBe(true)
})

it('delivers a later request’s queued prompt to a paired thread Stop all held, as soon as its turn is free (#1203)', async () => {
  const native = await codexFixture(undefined, false, 10_000); cleanups.push(native.cleanup)
  const f = await master(native.adapter), first = await f.call('start_thread', f.start())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('start-refused')
  const turn = () => f.socket.shell().host.threads.find(item => item.id === first.target.threadId)?.lastTurn?.status
  await vi.waitFor(() => expect(turn()).toBe('running'))
  const codexId = (await native.driver.requests()).findLast(item => item.method === 'turn/start')!.params!.threadId as string
  const aliases = JSON.parse(await readFile(join(native.root, 'codex-threads.json'), 'utf8')) as Record<string, { codexThreadId: string }>
  const nativeId = Object.entries(aliases).find(([, value]) => value.codexThreadId === codexId)![0]
  await native.driver.completeTurn(nativeId, 'Synthetic completion')
  await vi.waitFor(() => expect(turn()).toBe('completed'))
  const confirmation = f.watcher.prepareStopAll()
  if (confirmation.status !== 'ok') throw new Error('stop-preview-refused')
  expect(await f.watcher.stopAll(confirmation.confirmationId)).toMatchObject({ status: 'ok' })
  // The user asks Watcher again. Its new request reaches the thread Stop all stopped: now while the turn is free, then a
  // queued prompt while the turn it started runs, which the owning host sends once that turn ends.
  const binding = f.workspace.registry.byThread(f.id)!, watcher = f.workspace.adapters.codex.state.threads.find(item => item.id === binding.sessionId)!
  watcher.status = 'idle'; watcher.lastTurn = { id: randomUUID(), status: 'completed' }; f.workspace.adapters.codex.emit()
  await f.control.commandShell({ type: 'refresh', provider: 'codex' })
  expect((await f.control.commandShell({ type: 'manual-send', threadId: f.id, draftId: randomUUID(), text: 'Synthetic second master request' })).error).toBeNull()
  // The user's own request: a stop receipt read back late may fence a standing scope for this Watcher turn after it.
  const requestId = f.watcher.state().requests.filter(request => !request.standingWatchId).at(-1)!.id
  expect(requestId).not.toBe(f.requestId)
  const send = (delivery: 'now' | 'queue', text: string) => f.call('send_to_thread', { requestId, retryKey: randomUUID(), target: first.target, delivery, text })
  const now = await send('now', 'Synthetic paired now')
  expect(now, JSON.stringify(now)).toMatchObject({ status: 'ok', receipt: { deliveryState: 'accepted' } })
  await vi.waitFor(() => expect(turn()).toBe('running'))
  expect(await send('queue', 'Synthetic paired note')).toMatchObject({ status: 'ok', receipt: { deliveryState: 'queued' } })
  const starts = async () => (await native.driver.requests()).filter(item => item.method === 'turn/start').length
  expect(await starts()).toBe(2)
  await native.driver.completeTurn(nativeId, 'Synthetic second completion')
  await vi.waitFor(async () => expect(await starts()).toBe(3), { timeout: 10_000 })
}, 60_000)

// Work across machines (#1032): the projects on both machines are copies of one GitHub repository, by their origin remotes.
const git = promisify(execFile)
async function origin(path: string, url: string): Promise<void> {
  await git('git', ['init', '-q', path])
  await git('git', ['-C', path, 'remote', 'add', 'origin', url])
}
async function acrossMachines(setting: WorkerMachineSetting = 'this-computer') {
  const choice = { setting }
  const f = await master(undefined, false, { setting: () => choice.setting })
  const local = f.control.shell().host.projects.find(item => item.providerId === 'codex')!
  await origin(local.path, 'git@github.com:millZach/Sotto.git')
  await origin(f.project.path, 'https://github.com/millZach/Sotto')
  // A start that stays on This computer names a model ready here; one placed on the paired machine names one ready there.
  const here = f.control.shell().host.models.find(item => item.providerId === 'codex' && item.ready)!
  // This computer's copy is a Git project, so a start these tests keep on its shared checkout says why (#2235).
  const shared = { sharedReason: 'Synthetic reason the user gave for the shared checkout.' }
  return { ...f, local, choice, onThisComputer: () => ({ ...f.start(), ...shared, project: { hostId: f.control.hostId()!, projectId: local.id } }),
    staysHere: () => ({ ...f.start(), ...shared, project: { hostId: f.control.hostId()!, projectId: local.id }, modelId: here.id }),
    // `call` waits for a started thread on the paired host; a start that stays here is read as Watcher reads it.
    startHere: async (input: unknown) => watcherToolSchemas.start_thread.output.parse(await f.watcher.invoke(f.id, 'start_thread', input)) }
}
const family = ({ win32: 'windows', darwin: 'macos', linux: 'linux' } as Record<string, 'windows' | 'macos' | 'linux'>)[process.platform]!

it('starts a worker on the paired machine new workers start on, in its copy of the project, and says where in the receipt (#1032)', async () => {
  const f = await acrossMachines()
  expect(f.hello.features).toContain('project-origins')
  f.choice.setting = f.pairing.hostId
  const listed = await f.call('list_machines', {})
  expect(listed).toMatchObject({ status: 'ok', newWorkersStart: { choice: 'machine', hostId: f.pairing.hostId, name: 'Synthetic remote' } })
  const raw = vi.spyOn(f.socket as unknown as { call(request: { op: string }): Promise<unknown> }, 'call')
  const input = f.onThisComputer(), started = await f.call('start_thread', input)
  if (started.status !== 'ok' || !('target' in started)) throw new Error(`start-refused: ${started.status === 'refused' ? started.message : ''}`)
  expect(started.target.hostId).toBe(f.pairing.hostId)
  expect(started.placement).toEqual({ hostId: f.pairing.hostId, name: 'Synthetic remote', awayFromDefault: false })
  expect(f.socket.shell().host.threads.find(thread => thread.id === started.target.threadId)?.projectId).toBe(f.project.id)
  // The owning host is sent the start as it goes: its own project, and neither the machine nor the setting.
  const packet = raw.mock.calls.map(([request]) => request).find(request => request.op === 'watcher-control') as unknown as { request: { call: { input: Record<string, unknown> } } }
  raw.mockRestore()
  expect(packet.request.call.input['project']).toEqual({ hostId: f.pairing.hostId, projectId: f.project.id })
  expect(packet.request.call.input).not.toHaveProperty('machine')
  expect(packet.request.call.input).not.toHaveProperty('os')
  // A retry reads the first receipt, wherever new workers start by then.
  f.choice.setting = 'this-computer'
  expect(await f.call('start_thread', input)).toMatchObject({ status: 'ok', receipt: { operationId: started.receipt.operationId }, target: started.target })
  expect(f.socket.shell().host.threads.filter(thread => thread.title === input.title)).toHaveLength(1)
  // Back on This computer, a start in the same project stays here; one that names the paired machine goes there, away from the default.
  const here = await f.startHere({ ...f.staysHere(), title: 'Synthetic local worker' })
  expect(here).toMatchObject({ status: 'ok', target: { hostId: f.control.hostId() }, placement: { hostId: f.control.hostId(), name: 'This computer', awayFromDefault: false } })
  expect(await f.call('start_thread', { ...f.onThisComputer(), machine: f.pairing.hostId, title: 'Synthetic named worker' })).toMatchObject({ status: 'ok',
    target: { hostId: f.pairing.hostId }, placement: { hostId: f.pairing.hostId, awayFromDefault: true } })
})

it('places starts made together one at a time under Watcher\'s choice, so each counts the ones before it in each machine\'s headroom (#1694)', async () => {
  const f = await acrossMachines('watcher')
  const GIB = 1024 ** 3, fresh = () => new Date().toISOString()
  const load = (cpuBusyPercent: number, availableMemoryBytes: number) => ({ observedAt: fresh(), windowMs: 2_000, cpuBusyPercent, loadAverage: null,
    availableMemoryBytes, windowStartAvailableMemoryBytes: availableMemoryBytes, memoryPressurePercent: null })
  // This computer is busy: no headroom. The paired machine has room for two workers by memory, less what is on its way there.
  vi.spyOn(HostFactsSource.prototype, 'load').mockImplementation(async () => load(99, 16 * GIB))
  const report = f.socket.hostFacts.bind(f.socket)
  vi.spyOn(f.socket, 'hostFacts').mockImplementation(async () => {
    const real = await report()
    return { ...real, facts: { ...real.facts, logicalCpuCount: 64, totalMemoryBytes: 64 * GIB }, load: load(1, 2 * GIB + 2 * 1.5 * GIB + GIB / 2) }
  })
  const listed = await f.call('list_machines', {})
  if (listed.status !== 'ok') throw new Error('list-refused')
  expect(listed.machines.map(machine => machine.headroom)).toEqual([0, 2])
  // Hold every start on its way to the paired machine, so its readings cannot see them and only the counting can.
  const gate = deferred(), control = f.socket.watcherControl!.bind(f.socket)
  let held = 0
  vi.spyOn(f.socket, 'watcherControl').mockImplementation(async (...args) => { held += 1; await gate.promise; return control(...args) })
  const placement = f.watcher.placement.bind(f.watcher), placements: string[] = []
  vi.spyOn(f.watcher, 'placement').mockImplementation(async (...args) => {
    const placed = await placement(...args)
    if (!('status' in placed)) placements.push(placed.hostId)
    return placed
  })
  const starts = [1, 2, 3].map(index => f.watcher.invoke(f.id, 'start_thread', { ...f.onThisComputer(), title: `Synthetic batch worker ${index}` }))
  await vi.waitFor(() => expect(held).toBe(2))
  gate.resolve()
  const placed = (await Promise.all(starts)).map(result => watcherToolSchemas.start_thread.output.parse(result))
  const there = placed.filter(result => result.status === 'ok' && 'placement' in result && result.placement?.hostId === f.pairing.hostId)
  expect(there).toHaveLength(2)
  for (const result of there) expect(result).toMatchObject({ placement: { note: 'This computer is busy, so Sotto started this one on Synthetic remote, which has more room for workers.' } })
  // The third found both machines with none, and was placed where its project is. This computer's fixture has no model of
  // the paired machine's, which every start here names, so admission then refuses it there for the model alone.
  expect(placements.toSorted()).toEqual([f.control.hostId(), f.pairing.hostId, f.pairing.hostId].toSorted())
  expect(placed.filter(result => !there.includes(result))).toEqual([expect.objectContaining({ status: 'refused', code: 'PROVIDER_UNAVAILABLE', message: 'Choose a ready worker model. Sotto will not switch accounts.' })])
  expect(held).toBe(2)
})

it('counts a start against its machine\'s headroom for a minute after its first prompt went, by this computer\'s clock (#1694)', async () => {
  const f = await acrossMachines('watcher')
  const GIB = 1024 ** 3
  // A host whose clock runs half a minute ahead: its readings must not be what decides when a start stops counting.
  const ahead = 30_000
  const load = (cpuBusyPercent: number, availableMemoryBytes: number) => ({ observedAt: new Date(Date.now() + ahead).toISOString(), windowMs: 2_000, cpuBusyPercent,
    loadAverage: null, availableMemoryBytes, windowStartAvailableMemoryBytes: availableMemoryBytes, memoryPressurePercent: null })
  vi.spyOn(HostFactsSource.prototype, 'load').mockImplementation(async () => ({ ...load(99, 16 * GIB), observedAt: new Date().toISOString() }))
  const report = f.socket.hostFacts.bind(f.socket)
  vi.spyOn(f.socket, 'hostFacts').mockImplementation(async () => {
    const real = await report()
    return { ...real, facts: { ...real.facts, logicalCpuCount: 64, totalMemoryBytes: 64 * GIB }, load: load(1, 2 * GIB + 2 * 1.5 * GIB + GIB / 2) }
  })
  const headroom = async () => { const listed = await f.call('list_machines', {}); if (listed.status !== 'ok') throw new Error('list-refused'); return listed.machines[1]!.headroom }
  expect(await headroom()).toBe(2)
  // The start reaches the paired machine and its first prompt is accepted there, so it is no longer on its way; the
  // readings cannot show it yet, so it still counts.
  const started = await f.call('start_thread', { ...f.onThisComputer(), title: 'Synthetic counted worker' })
  expect(started).toMatchObject({ status: 'ok', target: { hostId: f.pairing.hostId } })
  const onItsWay = () => (f.watcher as unknown as { startsNotYetSentOn(hostId: string): string[] }).startsNotYetSentOn(f.pairing.hostId)
  await expect.poll(onItsWay).toEqual([])
  expect(await headroom()).toBe(1)
  // A minute after its start call ended, by this computer's clock, the readings are taken to show what it uses.
  const now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now + MACHINE_START_SETTLES_MS + 1)
  expect(await headroom()).toBe(2)
})

it('keeps counting a check waiting its turn until it is sent, and forgets a start whose first prompt failed (#1694)', async () => {
  const f = await acrossMachines('watcher')
  type Reserved = { target: WatcherThreadTarget; operationId: string; notYetSent: boolean; failed: boolean }
  const books = f.watcher as unknown as { notePlaced(target: WatcherThreadTarget, operationId: string): void; noteStartEnded(target: WatcherThreadTarget, failed: boolean): void
    placedSince(hostId: string): string[]; reservedStarts(): readonly Reserved[] }
  const host = f.pairing.hostId, check = { hostId: host, threadId: 'synthetic-waiting-check' }, failing = { hostId: host, threadId: 'synthetic-failed-start' }
  let reserved: Reserved[] = [{ target: check, operationId: randomUUID(), notYetSent: true, failed: false }]
  vi.spyOn(books, 'reservedStarts').mockImplementation(() => reserved)
  const now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  // A check's call answers while it waits its turn; it is still on its way, so its minute has not begun.
  books.notePlaced(check, randomUUID()); books.noteStartEnded(check, false)
  clock.mockReturnValue(now + 10 * MACHINE_START_SETTLES_MS)
  expect(books.placedSince(host)).toEqual([check.threadId])
  // Sent at last: it counts for a minute from when Sotto saw it go.
  reserved = [{ ...reserved[0]!, notYetSent: false }]
  expect(books.placedSince(host)).toEqual([check.threadId])
  clock.mockReturnValue(now + 11 * MACHINE_START_SETTLES_MS)
  expect(books.placedSince(host)).toEqual([check.threadId])
  clock.mockReturnValue(now + 11 * MACHINE_START_SETTLES_MS + 1)
  expect(books.placedSince(host)).toEqual([])
  // A start whose call answered that it failed started nothing; one that fails later, while still reserved, too.
  books.notePlaced(failing, randomUUID()); books.noteStartEnded(failing, true)
  expect(books.placedSince(host)).toEqual([])
  books.notePlaced(failing, randomUUID())
  reserved = [{ target: failing, operationId: randomUUID(), notYetSent: false, failed: true }]
  expect(books.placedSince(host)).toEqual([])
  // A start whose reservation was let go of once its first prompt failed, such as a check whose turn came, counts no
  // more: its operation, read where it sits in the record, says so.
  const view = vi.spyOn(f.control.watcherRecords, 'view')
  const lost = { hostId: host, threadId: 'synthetic-failed-check' }, operationId = randomUUID()
  view.mockReturnValue({ ...f.control.watcherRecords.view(), operations: [{ id: operationId, target: lost, deliveryState: 'queued' }] } as never)
  books.notePlaced(lost, operationId)
  expect(books.placedSince(host)).toEqual([lost.threadId])
  view.mockReturnValue({ ...f.control.watcherRecords.view(), operations: [{ id: operationId, target: lost, deliveryState: 'failed' }] } as never)
  expect(books.placedSince(host)).toEqual([])
  view.mockRestore()
  // One start noted twice is kept once, so the minute that ends it ends all of it.
  reserved = []
  books.notePlaced(check, randomUUID()); books.notePlaced(check, randomUUID())
  expect(books.placedSince(host)).toEqual([check.threadId])
  clock.mockReturnValue(now + 13 * MACHINE_START_SETTLES_MS)
  expect(books.placedSince(host)).toEqual([])
})

it('starts on This computer and says why when the paired machine new workers start on is not connected (#1032)', async () => {
  const f = await acrossMachines()
  f.choice.setting = f.pairing.hostId
  Object.assign(f.connection, { available: () => false })
  const started = await f.startHere(f.staysHere())
  expect(started).toMatchObject({ status: 'ok', target: { hostId: f.control.hostId() }, placement: { hostId: f.control.hostId(), awayFromDefault: true,
    note: 'Synthetic remote, where new workers start, is not connected, so this one started on This computer.' } })
  // The room shows the same placement under the start's card, from memory as the receipt holds it.
  const room = f.watcher.get()
  if (room.status !== 'ok' || started.status !== 'ok' || !('receipt' in started)) throw new Error('room-unreadable')
  expect(room.state.receiptPlacements).toContainEqual({ operationId: started.receipt.operationId, placement: started.placement })
})

it('keeps a start that reuses a worktree or a base branch read here on This computer, away from the default, and says why (#1032)', async () => {
  const f = await acrossMachines()
  await initializeGitRepository(f.local.path)
  vi.spyOn(f.workspace.host, 'workingCopyOptions').mockResolvedValue({ isGit: true, currentBranch: 'main', branches: ['main'],
    worktrees: [{ path: f.local.path, branch: 'main' }] })
  f.choice.setting = f.pairing.hostId
  const choices = await f.call('list_working_copies', { project: f.staysHere().project })
  if (choices.status !== 'ok' || !('choices' in choices)) throw new Error('copy read refused')
  const worktree = { kind: 'existing-worktree', choiceId: choices.choices.find(item => item.kind === 'existing-worktree')!.choiceId }
  const base = choices.baseRefs.find(item => item.name === 'main')!.choiceId
  const placement = (note: string) => ({ hostId: f.control.hostId(), name: 'This computer', awayFromDefault: true, note })
  // Zach, October 25, 2026: these choices tie a start that names neither machine nor system to this computer.
  expect(await f.startHere({ ...f.staysHere(), title: 'Synthetic reused worktree', workingCopy: worktree })).toMatchObject({ status: 'ok',
    target: { hostId: f.control.hostId() }, placement: placement('It reuses a worktree on This computer, so it started here rather than on Synthetic remote, where new workers start.') })
  expect(await f.startHere({ ...f.staysHere(), title: 'Synthetic base branch', baseRefChoiceId: base })).toMatchObject({ status: 'ok',
    target: { hostId: f.control.hostId() }, effectiveChoices: { baseRefChoiceId: base },
    placement: placement('Its base branch was read on This computer, so it started here rather than on Synthetic remote, where new workers start.') })
  // Naming the paired machine is still refused: those choices mean nothing in its copy, and it is sent nothing.
  for (const choice of [{ workingCopy: worktree }, { baseRefChoiceId: base }]) {
    expect(await f.startHere({ ...f.staysHere(), ...choice, machine: f.pairing.hostId, title: 'Synthetic named machine' }))
      .toMatchObject({ status: 'refused', code: 'WORKING_COPY_CHANGED' })
  }
  expect(f.socket.shell().host.threads.filter(thread => ['Synthetic reused worktree', 'Synthetic base branch', 'Synthetic named machine'].includes(thread.title))).toEqual([])
})

it('refuses in plain words a machine with no copy of the project whose Sotto cannot set one up, and sends it nothing (#1032, #1690)', async () => {
  const f = await acrossMachines()
  expect(f.hello.features).toContain('project-setup')
  await git('git', ['-C', f.project.path, 'remote', 'set-url', 'origin', 'https://github.com/someone/Elsewhere.git'])
  // As an older host that lists no project-setup: a host that does would clone the repository from GitHub.
  const socket = f.socket as unknown as { features: readonly string[] }
  socket.features = socket.features.filter(feature => feature !== 'project-setup')
  expect(f.router.watcherHosts().hosts()[0]).toMatchObject({ origins: true, setUp: false })
  const writes = vi.spyOn(f.socket, 'watcherControl')
  const refused = await f.call('start_thread', { ...f.onThisComputer(), machine: f.pairing.hostId })
  expect(refused).toMatchObject({ status: 'refused', code: 'HOST_FEATURE_UNAVAILABLE',
    message: `Synthetic remote has no copy of ${f.local.title}, and its Sotto is too old to set one up. Update Sotto on it, or add the project there. Nothing was started.` })
  expect(writes).not.toHaveBeenCalled()
  expect(f.control.watcherRecords.copy().operations).toHaveLength(0)
})

it('takes explicit placement on an older host that reports no facts, and says to update it for a project it cannot match (#1032)', async () => {
  const f = await acrossMachines()
  const socket = f.socket as unknown as { features: readonly string[] }
  socket.features = socket.features.filter(feature => feature !== 'host-facts' && feature !== 'project-origins')
  expect(f.router.watcherHosts().hosts()[0]).toMatchObject({ facts: false, origins: false })
  const started = await f.call('start_thread', { ...f.start(), machine: f.pairing.hostId })
  expect(started).toMatchObject({ status: 'ok', target: { hostId: f.pairing.hostId }, placement: { hostId: f.pairing.hostId, name: 'Synthetic remote' } })
  expect(await f.call('start_thread', { ...f.onThisComputer(), machine: f.pairing.hostId })).toMatchObject({ status: 'refused', code: 'HOST_FEATURE_UNAVAILABLE',
    message: 'Synthetic remote cannot say which repository its projects are copies of. Update Sotto on it, or name one of its projects from list_projects. Nothing was started.' })
  // A system named beside it cannot be checked on a host that does not say what it runs.
  expect(await f.call('start_thread', { ...f.start(), machine: f.pairing.hostId, os: family })).toMatchObject({ status: 'refused', code: 'HOST_FEATURE_UNAVAILABLE' })
})

it('starts a worker that names a system on a machine of it, and refuses one no connected machine runs without starting anything (#1032)', async () => {
  const f = await acrossMachines()
  f.choice.setting = f.pairing.hostId
  // Both machines run this system here; the machine new workers start on comes first.
  expect(await f.call('start_thread', { ...f.onThisComputer(), os: family })).toMatchObject({ status: 'ok', target: { hostId: f.pairing.hostId } })
  const other = family === 'macos' ? 'linux' : 'macos', writes = vi.spyOn(f.socket, 'watcherControl'), before = f.control.watcherRecords.copy().operations.length
  expect(await f.call('start_thread', { ...f.onThisComputer(), os: other })).toMatchObject({ status: 'refused', code: 'HOST_DISCONNECTED',
    message: other === 'macos' ? 'No Mac is connected. Connect a Mac, or run this on This computer. Nothing was started.'
      : 'No Linux machine is connected. Connect a Linux machine, or run this on This computer. Nothing was started.' })
  expect(writes).not.toHaveBeenCalled()
  expect(f.control.watcherRecords.copy().operations).toHaveLength(before)
})

// Starting from a thread's branch (#1033): This computer's project is a repository with a branch, and a thread works in it.
async function fromBranch() {
  const f = await acrossMachines()
  const run = async (...args: string[]) => (await git('git', ['-C', f.local.path, '-c', 'user.name=Sotto test', '-c', 'user.email=test@example.invalid', ...args])).stdout.trim()
  await writeFile(join(f.local.path, 'README.md'), '# Project\n'); await run('add', 'README.md'); await run('commit', '-q', '-m', 'Start the project')
  await run('switch', '-q', '-c', 'feat/x')
  await writeFile(join(f.local.path, 'x.txt'), 'x\n'); await run('add', 'x.txt'); await run('commit', '-q', '-m', 'Add x')
  const here = f.control.shell().host.models.find(item => item.providerId === 'codex' && item.ready)!
  const source = randomUUID()
  expect((await f.control.commandShell({ type: 'create-thread', threadId: source, projectId: f.local.id, title: 'Synthetic source', modelId: here.id, workingCopy: 'shared' })).error).toBeNull()
  return { ...f, run, commit: await run('rev-parse', 'HEAD'), fromThread: { hostId: f.control.hostId()!, threadId: source } }
}

it('starts a worker on the paired machine from a thread’s branch on This computer, in a new worktree on that branch, and says so (#1033)', async () => {
  const f = await fromBranch()
  expect(f.hello.features).toContain('branch-moves')
  const raw = vi.spyOn(f.socket as unknown as { call(request: { op: string }): Promise<unknown> }, 'call')
  const started = await f.call('start_thread', { ...f.onThisComputer(), machine: f.pairing.hostId, workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread })
  if (started.status !== 'ok' || !('target' in started)) throw new Error(`start-refused: ${started.status === 'refused' ? started.message : ''}`)
  expect(started.startedFrom).toEqual({ hostId: f.pairing.hostId, name: 'Synthetic remote', branch: 'feat/x', note: 'Started on Synthetic remote from feat/x.' })
  // The host is sent the move the start comes from, and neither the thread nor the machine it named.
  const packet = raw.mock.calls.map(([request]) => request).find(request => request.op === 'watcher-control') as unknown as { request: { call: { input: Record<string, unknown> } } }
  raw.mockRestore()
  const moveId = packet.request.call.input['fromMove'] as string
  expect(moveId).toMatch(/^[0-9a-f-]{36}$/u)
  expect(packet.request.call.input).not.toHaveProperty('fromThread')
  expect(packet.request.call.input).not.toHaveProperty('testRun')
  // Only which thread the branch came from, its machine, and this desktop, the one that may bring the commits back there (#1030).
  expect(packet.request.call.input['madeFrom']).toEqual({ thread: f.fromThread.threadId, host: f.fromThread.hostId, by: f.control.hostId() })
  // The worker's worktree on the host is made from the move's incoming ref, on the branch's own name.
  await expect.poll(() => f.socket.shell().host.threads.find(thread => thread.id === started.target.threadId)?.worktree?.status, { timeout: 20_000 }).toBe('ready')
  const worktree = f.socket.shell().host.threads.find(thread => thread.id === started.target.threadId)!.worktree!
  expect(worktree).toMatchObject({ branch: 'feat/x', incomingRef: `refs/sotto/incoming/${moveId}/feat/x`, madeFrom: { thread: f.fromThread.threadId, host: f.fromThread.hostId, by: f.control.hostId() } })
  expect((await git('git', ['-C', worktree.path!, 'rev-parse', 'HEAD'])).stdout.trim()).toBe(f.commit)
})

it('refuses a start from a thread with uncommitted work in the move’s words, and a test run starts from a snapshot of it (#1033)', async () => {
  const f = await fromBranch()
  await writeFile(join(f.local.path, 'x.txt'), 'edited\n'); await writeFile(join(f.local.path, 'new.txt'), 'new\n')
  const refused = await f.startHere({ ...f.staysHere(), workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread })
  expect(refused).toMatchObject({ status: 'refused', code: 'WORKING_COPY_UNAVAILABLE', message: branchMoveWords.uncommitted })
  expect(f.control.shell().host.threads.filter(thread => thread.title === 'Synthetic remote worker')).toHaveLength(0)
  expect(await f.run('for-each-ref', 'refs/sotto')).toBe('')
  const tested = await f.startHere({ ...f.staysHere(), title: 'Synthetic test run', workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread, testRun: true })
  if (tested.status !== 'ok' || !('target' in tested)) throw new Error(`start-refused: ${tested.status === 'refused' ? tested.message : ''}`)
  expect(tested.startedFrom).toEqual({ hostId: f.control.hostId(), name: 'This computer', branch: 'feat/x', snapshot: { untracked: ['new.txt'], untrackedCount: 1 },
    note: expect.stringMatching(/^Started on This computer from feat\/x with your uncommitted changes as they were at \d{1,2}\D\d\d\D*? \(1 untracked file\)\.$/u) })
  await expect.poll(() => f.control.shell().host.threads.find(thread => thread.id === tested.target.threadId)?.worktree?.status, { timeout: 20_000 }).toBe('ready')
  const worktree = f.control.shell().host.threads.find(thread => thread.id === tested.target.threadId)!.worktree!
  // The source thread holds feat/x, so the worker's branch takes the next name; its folder has the uncommitted work.
  expect(worktree.branch).toBe('feat/x-2')
  // Beside its source, the worker names it without a machine (#1030).
  expect(worktree.madeFrom).toEqual({ thread: f.fromThread.threadId })
  // As committed: this computer's own `core.autocrlf` may give a checkout CRLF on the way out.
  expect((await readFile(join(worktree.path!, 'new.txt'), 'utf8')).replace(/\r\n/gu, '\n')).toBe('new\n')
  expect((await readFile(join(worktree.path!, 'x.txt'), 'utf8')).replace(/\r\n/gu, '\n')).toBe('edited\n')
  // The source is as it was: on feat/x, its changes uncommitted, nothing stashed.
  expect(await f.run('symbolic-ref', '--short', 'HEAD')).toBe('feat/x')
  // Trimmed, so the first line's leading space is gone.
  expect(await f.run('status', '--porcelain')).toBe('M x.txt\n?? new.txt')
  expect(await f.run('stash', 'list')).toBe('')
  // Watcher never names a move itself.
  expect(await f.startHere({ ...f.staysHere(), workingCopy: { kind: 'new-worktree' }, fromMove: randomUUID() })).toMatchObject({ status: 'refused', code: 'INVALID_INPUT' })
  // Nor the fetched branch a copy Sotto set up starts from (#1690).
  expect(await f.startHere({ ...f.staysHere(), workingCopy: { kind: 'new-worktree' }, fromOrigin: 'main' })).toMatchObject({ status: 'refused', code: 'INVALID_INPUT' })
})

for (const where of ['paired', 'here'] as const) {
  it(`lets go of a moved branch when its start is stopped after the branch arrived, ${where === 'paired' ? 'on the paired machine' : 'on This computer'} (#1033)`, async () => {
    const f = await fromBranch()
    // The branch arrives, then the user stops Watcher's request before the start goes.
    const move = DesktopBranchMoves.prototype.forStart
    const forStart = vi.spyOn(DesktopBranchMoves.prototype, 'forStart').mockImplementation(async function (this: DesktopBranchMoves, input) {
      const moved = await move.call(this, input)
      expect(moved.type).toBe('moved')
      await f.control.watcherRecords.update(record => {
        for (const request of record.requests) if (request.state === 'active') { request.state = 'stopped'; request.closedAt = new Date().toISOString() }
      })
      return moved
    })
    try {
      const started = where === 'paired'
        ? await f.call('start_thread', { ...f.onThisComputer(), machine: f.pairing.hostId, workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread })
        : await f.startHere({ ...f.staysHere(), workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread })
      expect(started).toMatchObject({ status: 'refused', code: 'REQUEST_NOT_ACTIVE' })
      expect(forStart).toHaveBeenCalledTimes(1)
      const repository = where === 'paired' ? f.project.path : f.local.path
      await expect.poll(async () => (await git('git', ['-C', repository, 'for-each-ref', 'refs/sotto'])).stdout.trim()).toBe('')
    } finally { forStart.mockRestore() }
  })
}

it('lets go of a moved branch once reconciling finds the start failed with no thread, after its answer was lost (#1033)', async () => {
  const f = await fromBranch()
  const refs = async () => (await git('git', ['-C', f.project.path, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/sotto'])).stdout.trim()
  // The branch has arrived on the paired machine. Its start there fails without making a thread, as when the ref is
  // missing as the worktree is made, and the answer never reaches this computer.
  const control = f.socket.watcherControl.bind(f.socket)
  vi.spyOn(f.socket, 'watcherControl').mockImplementationOnce(async (request, ...rest) => {
    const [ref, commit] = (await refs()).split(' ')
    await git('git', ['-C', f.project.path, 'update-ref', '-d', ref!])
    const answer = await control(request, ...rest)
    expect(answer).toMatchObject({ status: 'refused', receipt: { deliveryState: 'failed' } })
    await git('git', ['-C', f.project.path, 'update-ref', ref!, commit!])
    throw new Error('synthetic-lost-answer')
  })
  try {
    const started = await f.call('start_thread', { ...f.onThisComputer(), machine: f.pairing.hostId, workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread })
    expect(started).toMatchObject({ status: 'refused', code: 'DELIVERY_UNCERTAIN' })
    expect(await refs()).not.toBe('')
    // Reconciling reads the failed receipt and a host with no such thread: the branch is let go.
    await expect.poll(refs, { timeout: 30_000 }).toBe('')
  } finally { vi.restoreAllMocks() }
}, 60_000)

for (const answer of ['accepted', 'uncertain'] as const) {
  it(`keeps a lost start’s moved branch when reconciling reads its receipt as ${answer} (#1033)`, async () => {
    const f = await fromBranch()
    const refs = async () => (await git('git', ['-C', f.project.path, 'for-each-ref', 'refs/sotto'])).stdout.trim()
    const watcher = f.watcher as unknown as { lostStartMoves: Map<string, unknown>; reconcileRemote(hostId?: string): Promise<void> }
    // The start is made on the paired machine, and its answer never reaches this computer.
    const control = f.socket.watcherControl.bind(f.socket)
    vi.spyOn(f.socket, 'watcherControl').mockImplementationOnce(async (request, ...rest) => {
      expect(await control(request, ...rest)).toMatchObject({ status: 'ok' })
      throw new Error('synthetic-lost-answer')
    })
    // The paired machine's receipt for the start reads as `answer`. For uncertain, its provider answers the first prompt
    // uncertain and never shows it in the thread, so the host's own receipt stays uncertain however often it looks again;
    // the stand-in would otherwise show it, and any later pass on the host, as one a provider connecting late brings
    // (Cursor's stand-in, since every Owl feature went to stable), reads it accepted. An accepted one is staged.
    if (answer === 'uncertain') {
      const execute = remote.native.execute.bind(remote.native)
      vi.spyOn(remote.native, 'execute').mockImplementation(async command => command.type === 'send' ? { accepted: false, uncertain: true } : execute(command))
    }
    const read = f.socket.watcherRead.bind(f.socket)
    let operationId: string | undefined
    const reported = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reported)
      if (!value || typeof value !== 'object') return value
      const item = Object.fromEntries(Object.entries(value).map(([name, field]) => [name, reported(field)]))
      return operationId && (item['id'] === operationId || item['operationId'] === operationId) && 'deliveryState' in item ? { ...item, deliveryState: answer } : item
    }
    const reads = vi.spyOn(f.socket, 'watcherRead').mockImplementation(async request => reported(await read(request)))
    try {
      const started = await f.call('start_thread', { ...f.onThisComputer(), machine: f.pairing.hostId, workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread })
      expect(started).toMatchObject({ status: 'refused', code: 'DELIVERY_UNCERTAIN' })
      operationId = (started as { receipt: { operationId: string } }).receipt.operationId
      reads.mockClear()
      await watcher.reconcileRemote(f.pairing.hostId)
      expect(reads).toHaveBeenCalled()
      expect((f.watcher as unknown as { view(): { operations: { id: string; deliveryState: string }[] } }).view().operations
        .find(operation => operation.id === operationId)?.deliveryState).toBe(answer)
      // An accepted start's thread owns the branch, and its entry is done with. An uncertain one may yet have made the
      // thread, so its entry waits for a later reconcile. Either way the branch stays.
      expect(watcher.lostStartMoves.size).toBe(answer === 'accepted' ? 0 : 1)
      expect(await refs()).not.toBe('')
    } finally { vi.restoreAllMocks() }
  }, 60_000)
}

it('lets go of a timed-out start’s moved branch once the paired machine shows it never had the start (#1033)', async () => {
  const f = await fromBranch()
  const refs = async () => (await git('git', ['-C', f.project.path, 'for-each-ref', 'refs/sotto'])).stdout.trim()
  const watcher = f.watcher as unknown as { lostStartMoves: Map<string, unknown>; timedOutStarts: Set<string> }
  const allowRemoval = deferred(), forgotten = deferred(), release = deferred()
  const branchMove = f.socket.branchMove.bind(f.socket)
  vi.spyOn(f.socket, 'branchMove').mockImplementation(async request => {
    if (request.action === 'forget') await allowRemoval.promise
    const result = await branchMove(request)
    if (request.action === 'forget') { forgotten.resolve(); await release.promise }
    return result
  })
  // The request for the start times out before it reaches the paired machine, which so never makes the thread.
  vi.spyOn(f.socket, 'watcherControl').mockImplementationOnce(async () => { throw Object.assign(new Error('synthetic-timeout'), { timedOut: true }) })
  try {
    const started = await f.call('start_thread', { ...f.onThisComputer(), machine: f.pairing.hostId, workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread })
    expect(started).toMatchObject({ status: 'refused', code: 'DELIVERY_UNCERTAIN' })
    expect(watcher.timedOutStarts.size).toBe(1)
    expect(await refs()).not.toBe('')
    // Watcher reconciles by itself after the timed-out start; nothing here asks it to.
    allowRemoval.resolve()
    await forgotten.promise
    // Git has removed the ref, but its RPC reply has not arrived: local bookkeeping is still pending.
    expect(await refs()).toBe('')
    expect(watcher.lostStartMoves.size).toBe(1)
    release.resolve()
    await vi.waitFor(() => expect(watcher.lostStartMoves.size).toBe(0))
  } finally { allowRemoval.resolve(); release.resolve(); vi.restoreAllMocks() }
}, 60_000)

it('keeps a lost start’s moved branch for the next reconcile when this computer has no host ID for a moment (#1033)', async () => {
  const f = await fromBranch()
  const refs = async () => (await git('git', ['-C', f.project.path, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/sotto'])).stdout.trim()
  const watcher = f.watcher as unknown as { madeThread: (...args: unknown[]) => boolean; lostStartMoves: Map<string, unknown>; reconcileRemote(hostId?: string): Promise<void> }
  // As the test above: the start fails on the paired machine with no thread, and its answer is lost.
  const control = f.socket.watcherControl.bind(f.socket)
  vi.spyOn(f.socket, 'watcherControl').mockImplementationOnce(async (request, ...rest) => {
    const [ref, commit] = (await refs()).split(' ')
    await git('git', ['-C', f.project.path, 'update-ref', '-d', ref!])
    await control(request, ...rest)
    await git('git', ['-C', f.project.path, 'update-ref', ref!, commit!])
    throw new Error('synthetic-lost-answer')
  })
  // While Sotto starts, this computer has no host ID, and asking whether the paired machine made the thread throws.
  const made = vi.spyOn(watcher, 'madeThread').mockImplementation(() => { throw new Error('synthetic-no-host-id') })
  try {
    const started = await f.call('start_thread', { ...f.onThisComputer(), machine: f.pairing.hostId, workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread })
    expect(started).toMatchObject({ status: 'refused', code: 'DELIVERY_UNCERTAIN' })
    await expect.poll(() => made.mock.calls.length, { timeout: 30_000 }).toBeGreaterThan(0)
    // Nothing was decided, so the branch and its entry wait.
    expect(watcher.lostStartMoves.size).toBe(1)
    expect(await refs()).not.toBe('')
    made.mockRestore()
    await watcher.reconcileRemote(f.pairing.hostId)
    await expect.poll(refs, { timeout: 30_000 }).toBe('')
    expect(watcher.lostStartMoves.size).toBe(0)
  } finally { vi.restoreAllMocks() }
}, 60_000)

it('lets go of a moved branch when the paired machine answers its start with a definite failure and no thread (#1033)', async () => {
  const f = await fromBranch()
  // The branch has arrived on the paired machine; its answer is a failed receipt for this very start, and it made no thread.
  vi.spyOn(f.socket, 'watcherControl').mockImplementationOnce(async request => {
    const { operation } = request
    return { status: 'refused', code: 'PROVIDER_UNAVAILABLE', message: 'Synthetic failure. Nothing was started.', retryable: false,
      receipt: { operationId: operation.id, target: operation.target, requestId: operation.requestId, deliveryState: 'failed', receiptId: operation.receiptId, cardId: operation.cardId } }
  })
  try {
    const started = await f.call('start_thread', { ...f.onThisComputer(), machine: f.pairing.hostId, workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread })
    expect(started).toMatchObject({ status: 'refused', code: 'PROVIDER_UNAVAILABLE', receipt: { deliveryState: 'failed' } })
    await expect.poll(async () => (await git('git', ['-C', f.project.path, 'for-each-ref', 'refs/sotto'])).stdout.trim()).toBe('')
  } finally { vi.restoreAllMocks() }
})

it('lets go of a moved branch when its permission is refused after the branch arrived, on This computer (#1033)', async () => {
  const f = await fromBranch()
  // The branch arrives, then the start's permission no longer fits, as when the user narrows New threads start with.
  const move = DesktopBranchMoves.prototype.forStart
  const watcher = f.watcher as unknown as { permission: (...args: unknown[]) => unknown }
  const forStart = vi.spyOn(DesktopBranchMoves.prototype, 'forStart').mockImplementation(async function (this: DesktopBranchMoves, input) {
    const moved = await move.call(this, input)
    expect(moved.type).toBe('moved')
    vi.spyOn(watcher, 'permission').mockImplementationOnce(() => { throw new Error('synthetic-permission-narrowed') })
    return moved
  })
  try {
    const started = await f.startHere({ ...f.staysHere(), workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread })
    expect(started).toMatchObject({ status: 'refused' })
    expect(forStart).toHaveBeenCalledTimes(1)
    await expect.poll(async () => (await git('git', ['-C', f.local.path, 'for-each-ref', 'refs/sotto'])).stdout.trim()).toBe('')
  } finally { forStart.mockRestore(); vi.restoreAllMocks() }
})

it('warns when starts the paired machine answered before its list holds them leave more than ten working there (#1032)', async () => {
  const f = await acrossMachines(), hostId = f.pairing.hostId
  // The paired machine's list as this computer holds it: nine threads working, and none of the starts below yet.
  const remoteHosts = (f.watcher as unknown as { remote: { snapshot(id: string): ReturnType<SocketHostService['shell']>['host'] | undefined } }).remote
  const real = remoteHosts.snapshot.bind(remoteHosts), shape = f.control.shell().host.threads.find(thread => thread.kind === 'watcher')!
  const nine = Array.from({ length: 9 }, (_, index) => ({ ...shape, id: `synthetic-working-${index}`, kind: undefined, status: 'running' as const, title: 'Synthetic busy thread' }))
  vi.spyOn(remoteHosts, 'snapshot').mockImplementation(id => {
    const snapshot = real(id)
    return snapshot && id === hostId ? { ...snapshot, threads: [...snapshot.threads.filter(thread => thread.title !== 'Synthetic held worker'), ...nine] } : snapshot
  })
  const held = () => ({ ...f.start(), machine: hostId, title: 'Synthetic held worker' })
  // The first start makes ten: no warning.
  const first = await f.call('start_thread', held())
  expect(first).toMatchObject({ status: 'ok', target: { hostId } })
  expect(first).not.toHaveProperty('warning')
  // The second counts the first, which the host answered but the list does not hold yet, and itself, once each: eleven.
  expect(await f.call('start_thread', held())).toMatchObject({ status: 'ok', warning: '11 threads are working on Synthetic remote. Synthetic remote may slow down.' })
})

it('counts a started worker the paired machine lists by its own turn, so one finished and kept for its background work is not working (#1032)', async () => {
  const f = await acrossMachines(), hostId = f.pairing.hostId
  const remoteHosts = (f.watcher as unknown as { remote: { snapshot(id: string): ReturnType<SocketHostService['shell']>['host'] | undefined } }).remote
  const real = remoteHosts.snapshot.bind(remoteHosts), shape = f.control.shell().host.threads.find(thread => thread.kind === 'watcher')!
  const nine = Array.from({ length: 9 }, (_, index) => ({ ...shape, id: `synthetic-working-${index}`, kind: undefined, status: 'running' as const, title: 'Synthetic busy thread' }))
  // The first worker's turn has finished on the paired machine; its background work keeps Watcher's hold on it.
  const finished = { threadId: '' }
  vi.spyOn(remoteHosts, 'snapshot').mockImplementation(id => {
    const snapshot = real(id)
    return snapshot && id === hostId ? { ...snapshot, threads: [...snapshot.threads.map(thread => thread.id === finished.threadId ? { ...thread, status: 'idle' as const,
      lastTurn: { id: 'synthetic-finished-turn', status: 'completed' as const }, backgroundWork: [{ id: randomUUID(), label: 'Synthetic background command', type: 'command' as const }] } : thread), ...nine] } : snapshot
  })
  const held = () => ({ ...f.start(), machine: hostId, title: 'Synthetic held worker' })
  const first = await f.call('start_thread', held())
  if (first.status !== 'ok' || !('target' in first)) throw new Error('first-start-refused')
  expect(first).not.toHaveProperty('warning')
  finished.threadId = first.target.threadId
  await expect.poll(() => f.control.watcherRecords.copy().reservations.some(item => item.target.threadId === first.target.threadId)).toBe(true)
  // Nine working and the new start make ten: the finished worker is counted by its turn, not as a start.
  const second = await f.call('start_thread', held())
  expect(second).toMatchObject({ status: 'ok', target: { hostId } })
  expect(second).not.toHaveProperty('warning')
})

it('does not count a start that never reached the paired machine among its working threads (#1032)', async () => {
  const f = await acrossMachines(), hostId = f.pairing.hostId
  const remoteHosts = (f.watcher as unknown as { remote: { snapshot(id: string): ReturnType<SocketHostService['shell']>['host'] | undefined } }).remote
  const real = remoteHosts.snapshot.bind(remoteHosts), shape = f.control.shell().host.threads.find(thread => thread.kind === 'watcher')!
  const nine = Array.from({ length: 9 }, (_, index) => ({ ...shape, id: `synthetic-working-${index}`, kind: undefined, status: 'running' as const, title: 'Synthetic busy thread' }))
  vi.spyOn(remoteHosts, 'snapshot').mockImplementation(id => {
    const snapshot = real(id)
    return snapshot && id === hostId ? { ...snapshot, threads: [...snapshot.threads, ...nine] } : snapshot
  })
  // The first start is lost on the way, before the host admits it, and its exact receipt cannot be read: it stays unconfirmed.
  vi.spyOn(f.socket, 'watcherControl').mockRejectedValueOnce(new Error('synthetic-connection-lost'))
  const reads = f.socket.watcherRead.bind(f.socket)
  vi.spyOn(f.socket, 'watcherRead').mockImplementation(async request => {
    if ((request as { call?: { name?: string } }).call?.name === 'read_operation') throw new Error('synthetic-connection-lost')
    return reads(request)
  })
  const held = () => ({ ...f.start(), machine: hostId, title: 'Synthetic held worker' })
  const lost = await f.call('start_thread', held())
  expect(lost).toMatchObject({ status: 'refused', code: 'DELIVERY_UNCERTAIN' })
  const operationId = 'receipt' in lost ? lost.receipt?.operationId : undefined
  expect(f.control.watcherRecords.copy().operations.find(item => item.id === operationId)?.deliveryState).toBe('uncertain')
  // Nine working and the new start make ten: an unconfirmed delivery alone is not a working thread.
  const next = await f.call('start_thread', held())
  expect(next).toMatchObject({ status: 'ok', target: { hostId } })
  expect(next).not.toHaveProperty('warning')
  expect(f.control.watcherRecords.copy().operations.find(item => item.id === operationId)?.deliveryState).toBe('uncertain')
})

it('reads the paired machine’s list once for every start it counts, rather than once per start (#1032)', async () => {
  const f = await acrossMachines(), hostId = f.pairing.hostId
  const remoteHosts = (f.watcher as unknown as { remote: { snapshot(id: string): ReturnType<SocketHostService['shell']>['host'] | undefined } }).remote
  const real = remoteHosts.snapshot.bind(remoteHosts), shape = f.control.shell().host.threads.find(thread => thread.kind === 'watcher')!
  const held = () => ({ ...f.start(), machine: hostId, title: 'Synthetic held worker' })
  const targets: WatcherThreadTarget[] = []
  for (let index = 0; index < 4; index++) {
    const started = await f.call('start_thread', held())
    if (started.status !== 'ok' || !('target' in started)) throw new Error('start-refused')
    targets.push(started.target)
  }
  // Five hundred idle threads, and none of the starts yet, every element read counted.
  const idle = Array.from({ length: 500 }, (_, index) => ({ ...shape, id: `synthetic-idle-${index}`, kind: undefined, status: 'idle' as const, title: 'Synthetic idle thread' }))
  let reads = 0
  const counted = new Proxy(idle, { get(target, property, receiver) {
    if (typeof property === 'string' && /^\d+$/u.test(property)) reads += 1
    return Reflect.get(target, property, receiver) as unknown
  } })
  vi.spyOn(remoteHosts, 'snapshot').mockImplementation(id => { const snapshot = real(id); return snapshot && id === hostId ? { ...snapshot, threads: counted } : snapshot })
  const warning = (f.watcher as unknown as { machineWorkingWarning(target: WatcherThreadTarget): object }).machineWorkingWarning(targets.at(-1)!)
  expect(warning).toEqual({})
  // One read to look the starts up and one to count: three earlier starts do not read it three more times.
  expect(reads).toBeLessThanOrEqual(2 * idle.length)
})

it('counts the new start by its own turn once the paired machine lists it, so a fast worker already finished is not working (#1032)', async () => {
  const f = await acrossMachines(), hostId = f.pairing.hostId
  const remoteHosts = (f.watcher as unknown as { remote: { snapshot(id: string): ReturnType<SocketHostService['shell']>['host'] | undefined } }).remote
  const real = remoteHosts.snapshot.bind(remoteHosts), shape = f.control.shell().host.threads.find(thread => thread.kind === 'watcher')!
  const started = await f.call('start_thread', { ...f.start(), machine: hostId, title: 'Synthetic fast worker' })
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start-refused')
  const ten = Array.from({ length: 10 }, (_, index) => ({ ...shape, id: `synthetic-working-${index}`, kind: undefined, status: 'running' as const, title: 'Synthetic busy thread' }))
  const fast = { ...shape, id: started.target.threadId, kind: undefined, title: 'Synthetic fast worker' }
  let list: AgentState['host']['threads'] = []
  vi.spyOn(remoteHosts, 'snapshot').mockImplementation(id => { const snapshot = real(id); return snapshot && id === hostId ? { ...snapshot, threads: list } : snapshot })
  const warning = () => (f.watcher as unknown as { machineWorkingWarning(target: WatcherThreadTarget): object }).machineWorkingWarning(started.target)
  // Ten working, and the new worker's turn already over before its answer came back: ten, not eleven.
  list = [...ten, { ...fast, status: 'idle', lastTurn: { id: 'synthetic-fast-turn', status: 'completed' } }]
  expect(warning()).toEqual({})
  // Still running, it is working.
  list = [...ten, { ...fast, status: 'running', lastTurn: { id: 'synthetic-fast-turn', status: 'running' } }]
  expect(warning()).toEqual({ warning: '11 threads are working on Synthetic remote. Synthetic remote may slow down.' })
  // Not listed yet, or listed before its first turn shows, it counts as starting.
  list = ten
  expect(warning()).toEqual({ warning: '11 threads are working on Synthetic remote. Synthetic remote may slow down.' })
  list = [...ten, { ...fast, status: 'idle', lastTurn: undefined, messages: [], summary: undefined }]
  expect(warning()).toEqual({ warning: '11 threads are working on Synthetic remote. Synthetic remote may slow down.' })
})

it('does not take an answer about another operation as the paired machine having made a start (#1032)', async () => {
  const f = await acrossMachines(), hostId = f.pairing.hostId
  const remoteHosts = (f.watcher as unknown as { remote: { snapshot(id: string): ReturnType<SocketHostService['shell']>['host'] | undefined } }).remote
  const real = remoteHosts.snapshot.bind(remoteHosts), shape = f.control.shell().host.threads.find(thread => thread.kind === 'watcher')!
  const nine = Array.from({ length: 9 }, (_, index) => ({ ...shape, id: `synthetic-working-${index}`, kind: undefined, status: 'running' as const, title: 'Synthetic busy thread' }))
  vi.spyOn(remoteHosts, 'snapshot').mockImplementation(id => {
    const snapshot = real(id)
    return snapshot && id === hostId ? { ...snapshot, threads: [...snapshot.threads.filter(thread => thread.title !== 'Synthetic held worker'), ...nine] } : snapshot
  })
  // The host answers the first start "ok", but its receipt names another operation.
  const control = f.socket.watcherControl.bind(f.socket)
  vi.spyOn(f.socket, 'watcherControl').mockImplementationOnce(async (...args) => {
    const answer = await control(...args) as { receipt: { operationId: string } }
    return { ...answer, receipt: { ...answer.receipt, operationId: randomUUID() } }
  })
  // Nothing of the host can be read back either: the projection would carry the host's own receipt for the start, which
  // is proof it was made, and reconciling the uncertain start reads it before the next start.
  vi.spyOn(f.socket, 'watcherRead').mockRejectedValue(new Error('synthetic-connection-lost'))
  const held = () => ({ ...f.start(), machine: hostId, title: 'Synthetic held worker' })
  const mismatched = await f.call('start_thread', held())
  expect(mismatched).toMatchObject({ status: 'refused', code: 'DELIVERY_UNCERTAIN' })
  const operationId = 'receipt' in mismatched ? mismatched.receipt?.operationId : undefined
  expect(f.control.watcherRecords.copy().operations.find(item => item.id === operationId)?.deliveryState).toBe('uncertain')
  // Nine working and the new start make ten: an answer that was not about the first start proves nothing of it.
  const next = await f.call('start_thread', held())
  expect(next).toMatchObject({ status: 'ok', target: { hostId } })
  expect(next).not.toHaveProperty('warning')
})

it('counts a start the paired machine lists before its first prompt is confirmed, while it waits for its first turn (#1032)', async () => {
  const f = await acrossMachines(), hostId = f.pairing.hostId
  const remoteHosts = (f.watcher as unknown as { remote: { snapshot(id: string): ReturnType<SocketHostService['shell']>['host'] | undefined } }).remote
  const real = remoteHosts.snapshot.bind(remoteHosts), shape = f.control.shell().host.threads.find(thread => thread.kind === 'watcher')!
  const nine = Array.from({ length: 9 }, (_, index) => ({ ...shape, id: `synthetic-working-${index}`, kind: undefined, status: 'running' as const, title: 'Synthetic busy thread' }))
  // The machine lists a start's thread, idle with no turn yet, while its first prompt is still on its way: neither accepted nor answered.
  const waiting = () => f.control.watcherRecords.view().operations.filter(item => item.action === 'start' && item.target.hostId === hostId && item.deliveryState === 'dispatching')
    .map(item => ({ ...shape, id: item.target.threadId, kind: undefined, status: 'idle' as const, lastTurn: undefined, messages: [], summary: undefined, title: 'Synthetic waiting worker' }))
  vi.spyOn(remoteHosts, 'snapshot').mockImplementation(id => {
    const snapshot = real(id)
    return snapshot && id === hostId ? { ...snapshot, threads: [...snapshot.threads.filter(thread => thread.title !== 'Synthetic held worker'), ...nine, ...waiting()] } : snapshot
  })
  const gate = deferred(), control = f.socket.watcherControl.bind(f.socket)
  let held = 0
  vi.spyOn(f.socket, 'watcherControl').mockImplementationOnce(async (...args) => { held += 1; await gate.promise; return control(...args) })
  const held1 = f.call('start_thread', { ...f.start(), machine: hostId, title: 'Synthetic held worker' })
  await vi.waitFor(() => expect(held).toBe(1))
  expect(waiting()).toHaveLength(1)
  // Nine running, the listed worker waiting for its first turn and the new start: eleven.
  expect(await f.call('start_thread', { ...f.start(), machine: hostId, title: 'Synthetic held worker' })).toMatchObject({ status: 'ok',
    warning: '11 threads are working on Synthetic remote. Synthetic remote may slow down.' })
  gate.resolve()
  expect(await held1).toMatchObject({ status: 'ok' })
})

it('refuses a machine or system while Work across machines is off, and lists no default (#1032)', async () => {
  const f = await master(undefined, false, undefined, HOLDS_CROSS_MACHINE)
  expect(f.hello.features).not.toContain('project-origins')
  expect(f.hello.features).not.toContain('project-setup')
  expect(await f.call('start_thread', { ...f.start(), machine: f.pairing.hostId })).toMatchObject({ status: 'refused', code: 'INVALID_INPUT' })
  expect(await f.call('start_thread', { ...f.start(), os: family })).toMatchObject({ status: 'refused', code: 'INVALID_INPUT' })
  // Nor a thread's branch to start from, or a test run (#1033).
  expect(await f.call('start_thread', { ...f.start(), workingCopy: { kind: 'new-worktree' }, fromThread: { hostId: f.pairing.hostId, threadId: 'x' } })).toMatchObject({ status: 'refused', code: 'INVALID_INPUT' })
  expect(await f.call('start_thread', { ...f.start(), testRun: true })).toMatchObject({ status: 'refused', code: 'INVALID_INPUT' })
  const listed = await f.call('list_machines', {})
  expect(listed).not.toHaveProperty('newWorkersStart')
  expect(await f.call('start_thread', f.start())).not.toHaveProperty('placement')
  const room = f.watcher.get()
  expect(room.status === 'ok' && room.state.receiptPlacements).toBeFalsy()
})

it('refuses a start that names a move on a host that holds Work across machines, even from a desktop that sends one (#1033)', async () => {
  const f = await master(undefined, false, undefined, HOLDS_CROSS_MACHINE)
  // A desktop that puts a move in the start it sends, with the digest made to match, as only Owl's Watcher would.
  const control = f.socket.watcherControl.bind(f.socket)
  vi.spyOn(f.socket, 'watcherControl').mockImplementation(async (request, ...rest) => {
    if (request.call.name !== 'start_thread') return control(request, ...rest)
    const input = watcherToolSchemas.start_thread.input.parse({ ...request.call.input, workingCopy: { kind: 'new-worktree' }, fromMove: randomUUID() })
    const operation = { ...request.operation, digest: createHash('sha256').update(JSON.stringify(['start_thread', input])).digest('hex') }
    return control({ ...request, operation, call: { name: 'start_thread', input } } as WatcherHostControl, ...rest)
  })
  const started = await f.call('start_thread', { ...f.start(), title: 'Synthetic moved start' })
  expect(started).toMatchObject({ status: 'refused', code: 'INVALID_INPUT' })
  expect(f.socket.shell().host.threads.some(thread => thread.title === 'Synthetic moved start')).toBe(false)
})

// One check at a time on a machine, for Watcher too (#1312).
it('runs Watcher’s checks on This computer one at a time, answers a waiting one at once, and the user’s Stop takes it out of the queue (#1312)', async () => {
  const f = await fromBranch()
  await writeFile(join(f.local.path, 'new.txt'), 'new\n')
  const made = (threadId: string) => f.control.shell().host.threads.some(thread => thread.id === threadId)
  const first = await f.startHere({ ...f.staysHere(), title: 'Synthetic first check', testRun: true })
  if (first.status !== 'ok' || !('target' in first)) throw new Error('first-refused')
  expect(first.check).toBeUndefined()
  expect(made(first.target.threadId)).toBe(true)
  // A second check, from the branch with its uncommitted work, waits behind the first; its call answers at once.
  const secondInput = { ...f.staysHere(), title: 'Synthetic second check', workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread, testRun: true }
  const second = await f.startHere(secondInput)
  if (second.status !== 'ok' || !('target' in second)) throw new Error('second-refused')
  expect(second.check).toEqual({ ahead: 1, note: 'Waiting for This computer\'s check to finish. 1 ahead. One check runs at a time on a machine, so its outcome stays working until it has run. Its thread is made when its turn comes. stop_thread on its target, or the user\'s Stop, takes it out of the queue.' })
  expect(second.startedFrom?.note).toMatch(/^Starts on This computer from feat\/x with your uncommitted changes as they were at /u)
  const third = await f.startHere({ ...f.staysHere(), title: 'Synthetic third check', testRun: true })
  if (third.status !== 'ok' || !('target' in third)) throw new Error('third-refused')
  expect(third.check?.ahead).toBe(2)
  // Nothing of a waiting check is made; its snapshot was taken when it was asked for, and its outcome reads working.
  expect(made(second.target.threadId)).toBe(false)
  expect(made(third.target.threadId)).toBe(false)
  expect(await f.run('for-each-ref', '--format=%(refname)', 'refs/sotto')).toMatch(/^refs\/sotto\/incoming\//u)
  const read = watcherToolSchemas.read_operation.output.parse(await f.watcher.invoke(f.id, 'read_operation', { operationId: second.receipt.operationId }))
  expect(read).toMatchObject({ status: 'ok', outcome: 'working', outcomeNote: expect.stringMatching(/^Waiting for This computer's check to finish\. 1 ahead\./u) })
  // A retry with the same key answers as the first call did, with the check's place now.
  expect(await f.startHere(secondInput)).toMatchObject({ status: 'ok', target: second.target, check: { ahead: 1 } })
  // A plain start is no check, and goes at once.
  const plain = await f.startHere({ ...f.staysHere(), title: 'Synthetic plain start' })
  if (plain.status !== 'ok' || !('target' in plain)) throw new Error('plain-refused')
  expect(made(plain.target.threadId)).toBe(true)

  // The user's Stop takes the waiting checks out of the queue: they read stopped, are never made, and the branch the second
  // would have started from is let go. The check running keeps its place until it is seen to end.
  await f.control.commandShell({ type: 'interrupt', threadId: f.id })
  const outcome = (operationId: string) => f.watcher.outcomeOf(f.control.watcherRecords.copy().operations.find(item => item.id === operationId)!)
  await vi.waitFor(() => expect([outcome(second.receipt.operationId), outcome(third.receipt.operationId)]).toEqual(['stopped', 'stopped']))
  const queue = (f.watcher as unknown as { options: { checks: CheckQueue } }).options.checks
  await vi.waitFor(() => expect(queue.ids()).toHaveLength(1))
  await vi.waitFor(async () => expect(await f.run('for-each-ref', 'refs/sotto')).toBe(''))
  expect(made(second.target.threadId)).toBe(false)
  expect(made(third.target.threadId)).toBe(false)
})

it('starts Watcher’s check in the check worktree, installing packages first and saying so while they install (#1312)', async () => {
  const f = await fromBranch()
  const installs: string[] = []
  let finish!: () => void
  f.workspace.host.allowCheckWorktrees(async folder => { installs.push(folder); await new Promise<void>(resolve => { finish = resolve }); return 'installed' })
  // The snapshot carries an untracked package-lock.json, which node_modules there was never installed from.
  await writeFile(join(f.local.path, 'package-lock.json'), '{ "lockfileVersion": 3 }\n')
  const call = f.watcher.startCall(f.id, 'start_thread', { ...f.staysHere(), title: 'Synthetic check', workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread, testRun: true }, { waitMs: 4_000 })
  // The call answers inside its wait while the start carries on: its first prompt waits for the install, so it reads as still under way.
  const started = await call.answer as { receipt: { operationId: string; target: { threadId: string } } }
  expect(started).toMatchObject({ status: 'refused', code: 'DELIVERY_UNCERTAIN', retryable: true })
  const worktree = () => f.control.shell().host.threads.find(thread => thread.id === started.receipt.target.threadId)?.worktree
  await vi.waitFor(() => expect(installs).toHaveLength(1))
  expect(worktree()).toMatchObject({ status: 'pending', reused: true, check: { install: 'running' } })
  expect(worktree()?.path).toContain('check-worktrees')
  const read = watcherToolSchemas.read_operation.output.parse(await f.watcher.invoke(f.id, 'read_operation', { operationId: started.receipt.operationId }))
  expect(read).toMatchObject({ status: 'ok', outcome: 'working',
    outcomeNote: 'Installing packages first, because package-lock.json changed since the last check on This computer. The checks start when that finishes. '
      + "Install scripts do not run, so a package that needs one is ready only once the check's thread runs npm rebuild." })
  finish()
  await call.settled
  expect(worktree()).toMatchObject({ status: 'ready', reused: true, check: {} })
}, 60_000)

it('sends a check to a host that keeps its own queue, which answers a waiting one at once and starts it when the one ahead ends; a stable desktop sends none (#1312)', async () => {
  const f = await master(undefined, false, { setting: () => 'this-computer' })
  expect(f.hello.features).toContain('watcher-check-queue')
  // The socket's own answer follows the desktop's Owl answer, which this fixture's socket leaves off.
  expect(f.socket.supportsWatcherCheckQueue).toBe(false)
  const owl = vi.spyOn(f.socket, 'supportsWatcherCheckQueue', 'get').mockReturnValue(true)
  expect(f.router.watcherHosts().hosts()[0]).toMatchObject({ checks: true })
  const raw = vi.spyOn(f.socket, 'watcherControl')
  const start = async (title: string) => watcherToolSchemas.start_thread.output.parse(await f.watcher.invoke(f.id, 'start_thread', { ...f.start(), title, testRun: true }))
  const first = await start('Synthetic first remote check')
  if (first.status !== 'ok' || !('target' in first)) throw new Error('first-refused')
  expect(first.check).toBeUndefined()
  await expect.poll(() => f.socket.shell().host.threads.some(thread => thread.id === first.target.threadId)).toBe(true)
  const second = await start('Synthetic second remote check')
  if (second.status !== 'ok' || !('target' in second)) throw new Error('second-refused')
  // The host's queue holds it; the desktop names the host as Watcher knows it.
  expect(second.check).toMatchObject({ ahead: 1, note: expect.stringMatching(/^Waiting for Synthetic remote's check to finish\. 1 ahead\./u) })
  const sent = raw.mock.calls.map(([request]) => request.call.input as Record<string, unknown>)
  expect(sent.every(input => input['check'] === true && !('testRun' in input))).toBe(true)
  expect(f.socket.shell().host.threads.some(thread => thread.id === second.target.threadId)).toBe(false)
  expect(f.control.watcherRecords.copy().operations.find(item => item.id === second.receipt.operationId)?.deliveryState).toBe('queued')
  // The host's provider ends the first check's turn, and the host makes the second.
  const native = (await remote.native.snapshot()).threads.find(item => item.title === 'Synthetic first remote check')!
  const brief = native.messages.find(message => message.role === 'user')!
  remote.native.event({ type: 'ready', threadId: native.id, text: 'Synthetic verdict: passed',
    activities: markTurnActivity([], { provider: 'codex', turnId: brief.id, status: 'completed' }) })
  await f.socket.command({ type: 'refresh', provider: 'codex' })
  await expect.poll(() => f.socket.shell().host.threads.some(thread => thread.id === second.target.threadId), { timeout: 5_000 }).toBe(true)
  // A stable desktop marks nothing as a check: the host is sent a plain start, as before.
  owl.mockReturnValue(false); raw.mockClear()
  const plain = await start('Synthetic stable test run')
  expect(plain).toMatchObject({ status: 'ok' })
  expect(raw.mock.calls[0]![0].call.input).not.toHaveProperty('check')
})

it('starts a waiting Watcher check once the one ahead ends, and Watcher’s stop_thread takes a waiting one out of the queue (#1312)', async () => {
  const f = await fromBranch()
  await writeFile(join(f.local.path, 'new.txt'), 'new\n')
  const made = (threadId: string) => f.control.shell().host.threads.some(thread => thread.id === threadId)
  const refs = () => f.run('for-each-ref', '--format=%(refname)', 'refs/sotto')
  const start = async (title: string, input: Record<string, unknown> = {}) => {
    const started = await f.startHere({ ...f.staysHere(), title, testRun: true, ...input })
    if (started.status !== 'ok' || !('target' in started)) throw new Error(`${title}-refused`)
    return started
  }
  const first = await start('Synthetic first check')
  const second = await start('Synthetic second check')
  const third = await start('Synthetic third check', { workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread })
  expect([second.check?.ahead, third.check?.ahead]).toEqual([1, 2])
  expect(await refs()).not.toBe('')
  // Watcher stops the third before its thread exists: it reads stopped, its branch goes, and the second moves up nothing.
  const stopped = await f.watcher.invoke(f.id, 'stop_thread', { requestId: f.requestId, retryKey: randomUUID(), target: third.target })
  expect(stopped).toMatchObject({ status: 'ok', stopRequested: true, receipt: { operationId: third.receipt.operationId, deliveryState: 'failed' } })
  expect(f.watcher.outcomeOf(f.control.watcherRecords.copy().operations.find(item => item.id === third.receipt.operationId)!)).toBe('stopped')
  await vi.waitFor(async () => expect(await refs()).toBe(''))
  const read = watcherToolSchemas.read_operation.output.parse(await f.watcher.invoke(f.id, 'read_operation', { operationId: second.receipt.operationId }))
  expect(read).toMatchObject({ outcome: 'working', outcomeNote: expect.stringMatching(/^Waiting for This computer's check to finish\. 1 ahead\./u) })
  // The first check's turn is answered, and the second is made and sent its first prompt.
  await f.control.watcherRecords.update(record => {
    const own = record.operations.find(item => item.id === first.receipt.operationId)!
    own.outcome = 'answered'; own.outcomeAt = new Date().toISOString()
  })
  await vi.waitFor(() => expect(made(second.target.threadId)).toBe(true))
  await vi.waitFor(() => expect(f.control.watcherRecords.copy().operations.find(item => item.id === second.receipt.operationId)?.deliveryState).toBe('accepted'))
  expect(made(third.target.threadId)).toBe(false)
})

it('lets go of a check’s branch when Sotto closes while its snapshot is being taken (#1312)', async () => {
  const f = await fromBranch()
  await writeFile(join(f.local.path, 'new.txt'), 'new\n')
  const first = await f.startHere({ ...f.staysHere(), title: 'Synthetic first check', testRun: true })
  expect(first).toMatchObject({ status: 'ok' })
  const move = DesktopBranchMoves.prototype.forStart, held = deferred<void>(), reached = deferred<void>()
  const forStart = vi.spyOn(DesktopBranchMoves.prototype, 'forStart').mockImplementation(async function (this: DesktopBranchMoves, input) {
    const moved = await move.call(this, input)
    reached.resolve(); await held.promise
    return moved
  })
  try {
    const asked = f.watcher.invoke(f.id, 'start_thread', { ...f.staysHere(), title: 'Synthetic closing check', workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread, testRun: true })
    await reached.promise
    expect(await f.run('for-each-ref', 'refs/sotto')).not.toBe('')
    f.watcher.close()
    held.resolve()
    await asked
    await f.watcher.drained()
    expect(await f.run('for-each-ref', 'refs/sotto')).toBe('')
  } finally { held.resolve(); forStart.mockRestore() }
})

it('lets go of the branch a check waiting on a paired host would have started from when it is stopped there first (#1312)', async () => {
  const f = await fromBranch()
  await writeFile(join(f.local.path, 'new.txt'), 'new\n')
  vi.spyOn(f.socket, 'supportsWatcherCheckQueue', 'get').mockReturnValue(true)
  const first = watcherToolSchemas.start_thread.output.parse(await f.watcher.invoke(f.id, 'start_thread', { ...f.start(), title: 'Synthetic first remote check', testRun: true }))
  expect(first).toMatchObject({ status: 'ok' })
  const waiting = watcherToolSchemas.start_thread.output.parse(await f.watcher.invoke(f.id, 'start_thread', { ...f.onThisComputer(), machine: f.pairing.hostId,
    title: 'Synthetic waiting remote check', workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread, testRun: true }))
  expect(waiting).toMatchObject({ status: 'ok', check: { ahead: 1 } })
  const refs = async () => (await git('git', ['-C', f.project.path, 'for-each-ref', 'refs/sotto'])).stdout.trim()
  expect(await refs()).not.toBe('')
  // The user stops Watcher's request: the host fails the waiting start, and this desktop lets its branch there go.
  await f.control.commandShell({ type: 'interrupt', threadId: f.id })
  await expect.poll(refs, { timeout: 10_000 }).toBe('')
})

it('keeps the branch a stopped check waiting on a paired host would have started from until that host has stopped it too (#1312)', async () => {
  const f = await fromBranch()
  await writeFile(join(f.local.path, 'new.txt'), 'new\n')
  vi.spyOn(f.socket, 'supportsWatcherCheckQueue', 'get').mockReturnValue(true)
  expect(await f.watcher.invoke(f.id, 'start_thread', { ...f.start(), title: 'Synthetic first remote check', testRun: true })).toMatchObject({ status: 'ok' })
  const refs = async () => (await git('git', ['-C', f.project.path, 'for-each-ref', '--format=%(refname)', 'refs/sotto'])).stdout.trim()
  const before = new Set((await refs()).split('\n'))
  const waiting = watcherToolSchemas.start_thread.output.parse(await f.watcher.invoke(f.id, 'start_thread', { ...f.onThisComputer(), machine: f.pairing.hostId,
    title: 'Synthetic waiting remote check', workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread, testRun: true }))
  expect(waiting).toMatchObject({ status: 'ok', check: { ahead: 1 } })
  // The waiting check's own ref. The first check's goes on its own once its check worktree has the commit (#1312, third part).
  const landed = (await refs()).split('\n').filter(ref => ref && !before.has(ref))
  expect(landed).toHaveLength(1)
  // The host cannot be read when the user stops the request: this desktop records the stop, and the host has not heard it.
  const read = vi.spyOn(f.socket, 'watcherRead').mockRejectedValue(new Error('synthetic lost read'))
  const forget = vi.spyOn(DesktopBranchMoves.prototype, 'forget')
  await f.control.commandShell({ type: 'interrupt', threadId: f.id })
  await vi.waitFor(() => expect(f.watcher.outcomeOf(f.control.watcherRecords.copy().operations.find(item => item.id === waiting.receipt!.operationId)!)).toBe('stopped'))
  await vi.waitFor(() => expect(read).toHaveBeenCalled())
  expect(forget).not.toHaveBeenCalled()
  expect((await refs()).split('\n')).toContain(landed[0])
  // Once the host is read again it hears the stop and fails the start there, and only then does the branch go.
  read.mockRestore()
  await expect.poll(refs, { timeout: 10_000 }).toBe('')
  expect(forget).toHaveBeenCalledTimes(1)
})

it('has a host whose Owl answer is off refuse a start marked as a check, starting nothing (#1312)', async () => {
  const f = await master(undefined, false, undefined, HOLDS_CROSS_MACHINE)
  expect(f.hello.features).not.toContain('watcher-check-queue')
  // A stable desktop never sends the flag; this one is made to, as an older Owl desktop could.
  const mutate = (f.watcher as unknown as { mutate(threadId: string, name: string, input: unknown): Promise<unknown> }).mutate.bind(f.watcher)
  // Below where a start's sharedReason is taken off, so it is left out here.
  const { sharedReason: _reason, ...start } = f.start(); void _reason
  const refused = watcherToolSchemas.start_thread.output.parse(await mutate(f.id, 'start_thread', { ...start, title: 'Synthetic stable check', check: true }))
  expect(refused).toMatchObject({ status: 'refused', code: 'HOST_FEATURE_UNAVAILABLE' })
  expect(f.socket.shell().host.threads.some(thread => thread.title === 'Synthetic stable check')).toBe(false)
})

// Watcher's stop_thread reaches a check waiting in a paired host's own queue (#1637).
async function waitingOnHost() {
  const f = await fromBranch()
  await writeFile(join(f.local.path, 'new.txt'), 'new\n')
  vi.spyOn(f.socket, 'supportsWatcherCheckQueue', 'get').mockReturnValue(true)
  const start = async (title: string, input: Record<string, unknown> = {}) => {
    const started = watcherToolSchemas.start_thread.output.parse(await f.watcher.invoke(f.id, 'start_thread', { ...f.start(), title, testRun: true, ...input }))
    if (started.status !== 'ok' || !('target' in started)) throw new Error(`${title}-refused`)
    return started
  }
  const first = await start('Synthetic first remote check')
  await expect.poll(() => f.socket.shell().host.threads.some(thread => thread.id === first.target.threadId)).toBe(true)
  const refs = async () => (await git('git', ['-C', f.project.path, 'for-each-ref', '--format=%(refname)', 'refs/sotto'])).stdout.trim()
  const before = new Set((await refs()).split('\n'))
  const waiting = await start('Synthetic waiting remote check', { ...f.onThisComputer(), machine: f.pairing.hostId, workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread })
  const landed = (await refs()).split('\n').filter(ref => ref && !before.has(ref))
  expect(landed).toHaveLength(1)
  const made = (threadId: string) => f.socket.shell().host.threads.some(thread => thread.id === threadId)
  const operation = (operationId: string) => f.control.watcherRecords.copy().operations.find(item => item.id === operationId)!
  // The host's own copy of a start, as its projection gives it to this desktop.
  const there = async (operationId: string) => watcherHostProjectionSchema.parse(await f.socket.watcherRead({ master: f.watcher.state().current! })).operations.find(item => item.id === operationId)
  const stop = (target: { hostId: string; threadId: string }, retryKey: string = randomUUID()) => f.watcher.invoke(f.id, 'stop_thread', { requestId: f.requestId, retryKey, target })
  return { ...f, start, first, waiting, landed: landed[0]!, refs, made, operation, there, stop }
}

it('has Watcher’s stop_thread take a check out of a paired host’s queue: it starts nothing there, reads stopped, and its branch goes once the host has failed it (#1637)', async () => {
  const f = await waitingOnHost()
  expect(f.hello.features).toContain('watcher-check-stop')
  expect(f.router.watcherHosts().hosts()[0]).toMatchObject({ checks: true, checkStop: true })
  // Its waiting words now say what This computer's do.
  expect(f.waiting.check).toEqual({ ahead: 1, note: 'Waiting for Synthetic remote\'s check to finish. 1 ahead. One check runs at a time on a machine, so its outcome stays working until it has run. Its thread is made when its turn comes. stop_thread on its target, or the user\'s Stop, takes it out of the queue.' })
  const forget = vi.spyOn(DesktopBranchMoves.prototype, 'forget')
  const stopped = await f.stop(f.waiting.target)
  expect(stopped).toMatchObject({ status: 'ok', stopRequested: true, receipt: { deliveryState: 'accepted', target: f.waiting.target } })
  // The host failed its start in the change that accepted the stop, and this desktop reads it stopped.
  expect(await f.there(f.waiting.receipt!.operationId)).toMatchObject({ deliveryState: 'failed', refusalCode: 'REQUEST_NOT_ACTIVE' })
  await vi.waitFor(() => expect(f.watcher.outcomeOf(f.operation(f.waiting.receipt!.operationId))).toBe('stopped'))
  await expect.poll(f.refs, { timeout: 10_000 }).not.toContain(f.landed)
  expect(forget).toHaveBeenCalledTimes(1)
  // It holds no place there: a check asked now has only the running one ahead, and is made when that one ends, while the
  // stopped one never is.
  const third = await f.start('Synthetic third remote check')
  expect(third.check?.ahead).toBe(1)
  const native = (await remote.native.snapshot()).threads.find(item => item.title === 'Synthetic first remote check')!
  const brief = native.messages.find(message => message.role === 'user')!
  remote.native.event({ type: 'ready', threadId: native.id, text: 'Synthetic verdict: passed',
    activities: markTurnActivity([], { provider: 'codex', turnId: brief.id, status: 'completed' }) })
  await f.socket.command({ type: 'refresh', provider: 'codex' })
  await expect.poll(() => f.made(third.target.threadId), { timeout: 5_000 }).toBe(true)
  expect(f.made(f.waiting.target.threadId)).toBe(false)
  // A check whose turn has come and whose first prompt has gone is stopped as any thread is, by a stop of its own: its
  // start stands. Its thread is made before its first prompt goes, so the host's record of the start is what says the
  // prompt went; a stop before that cancels it (the next test).
  await vi.waitFor(async () => expect(['queued', 'dispatching']).not.toContain((await f.there(third.receipt!.operationId))?.deliveryState), { timeout: 10_000 })
  const running = await f.stop(third.target)
  const ownStop = f.control.watcherRecords.copy().operations.filter(item => item.action === 'stop' && item.target.threadId === third.target.threadId)
  expect(ownStop).toHaveLength(1)
  expect((running as { receipt?: { operationId: string } }).receipt?.operationId).toBe(ownStop[0]!.id)
  expect(f.operation(third.receipt!.operationId).deliveryState).not.toBe('failed')
})

it('has Watcher’s stop of a check whose thread is made but whose first prompt has not gone stop it as any thread, cancelling that prompt (#1637)', async () => {
  const f = await waitingOnHost()
  // The host makes the waiting check's thread when its turn comes; its first prompt is held on the way.
  const control = Object.getPrototypeOf(f.control) as { commandFromWatcher: (...args: unknown[]) => Promise<unknown> }
  const commandFromWatcher = control.commandFromWatcher
  const reached = deferred<void>(), held = deferred<void>()
  vi.spyOn(control, 'commandFromWatcher').mockImplementation(async function (this: unknown, ...args: unknown[]) {
    const command = args[0] as { type: string; threadId?: string }
    if (command.type === 'manual-send' && command.threadId === f.waiting.target.threadId) { reached.resolve(); await held.promise }
    return commandFromWatcher.apply(this, args)
  })
  const native = (await remote.native.snapshot()).threads.find(item => item.title === 'Synthetic first remote check')!
  const brief = native.messages.find(message => message.role === 'user')!
  remote.native.event({ type: 'ready', threadId: native.id, text: 'Synthetic verdict: passed',
    activities: markTurnActivity([], { provider: 'codex', turnId: brief.id, status: 'completed' }) })
  await f.socket.command({ type: 'refresh', provider: 'codex' })
  await reached.promise
  await expect.poll(() => f.made(f.waiting.target.threadId), { timeout: 5_000 }).toBe(true)
  // The host decides: the check is no longer waiting, so the stop takes the normal path. It stops the thread, and the first
  // prompt still on its way is cancelled with it, as a stop cancels any prompt waiting for its thread.
  expect(await f.there(f.waiting.receipt!.operationId)).toMatchObject({ deliveryState: 'dispatching' })
  const fast = vi.spyOn(WatcherService.prototype as unknown as { stopQueuedCheck(stop: unknown): Promise<boolean> }, 'stopQueuedCheck')
  await f.stop(f.waiting.target)
  // The host did not take it out as a waiting check: it was no longer one.
  expect(fast).toHaveBeenCalled()
  expect(await Promise.all(fast.mock.results.map(result => result.value as Promise<boolean>))).toEqual(fast.mock.results.map(() => false))
  held.resolve()
  expect(f.control.watcherRecords.copy().operations.filter(item => item.action === 'stop' && item.target.threadId === f.waiting.target.threadId)).toHaveLength(1)
  await vi.waitFor(async () => expect(await f.there(f.waiting.receipt!.operationId)).toMatchObject({ deliveryState: 'failed', refusalCode: 'REQUEST_NOT_ACTIVE' }), { timeout: 10_000 })
  await vi.waitFor(() => expect(f.watcher.outcomeOf(f.operation(f.waiting.receipt!.operationId))).toBe('stopped'), { timeout: 10_000 })
  const made = (await remote.native.snapshot()).threads.find(item => item.title === 'Synthetic waiting remote check')
  expect(made?.messages.some(message => message.role === 'user') ?? false).toBe(false)
})

it('reads back a Watcher stop of a check on a paired host whose answer was lost, so the check is neither left queued nor stopped twice (#1637)', async () => {
  const f = await waitingOnHost()
  const control = f.socket.watcherControl.bind(f.socket)
  const lost = vi.spyOn(f.socket, 'watcherControl').mockImplementationOnce(async (...args) => { await control(...args); throw new Error('synthetic lost answer') })
  const retryKey = randomUUID()
  expect(await f.stop(f.waiting.target, retryKey)).toMatchObject({ status: 'refused', code: 'DELIVERY_UNCERTAIN' })
  lost.mockRestore()
  // The host stopped it; reconciling reads that, and the branch goes.
  expect(await f.there(f.waiting.receipt!.operationId)).toMatchObject({ deliveryState: 'failed', refusalCode: 'REQUEST_NOT_ACTIVE' })
  await vi.waitFor(() => expect(f.watcher.outcomeOf(f.operation(f.waiting.receipt!.operationId))).toBe('stopped'), { timeout: 10_000 })
  await expect.poll(f.refs, { timeout: 10_000 }).not.toContain(f.landed)
  // The same call again answers with the one stop's receipt, and sends nothing new.
  const sent = vi.spyOn(f.socket, 'watcherControl')
  const again = await f.stop(f.waiting.target, retryKey)
  expect(again).toMatchObject({ status: 'ok', stopRequested: true, receipt: { deliveryState: 'accepted' } })
  expect(sent).not.toHaveBeenCalled()
  expect(f.control.watcherRecords.copy().operations.filter(item => item.action === 'stop')).toHaveLength(1)
})

it('keeps a host check’s waiting words on the user’s Stop, and refuses Watcher’s stop_thread as before, for a host without watcher-check-stop (#1637)', async () => {
  vi.spyOn(SocketHostService.prototype, 'supportsWatcherCheckStop', 'get').mockReturnValue(false)
  const f = await waitingOnHost()
  expect(f.waiting.check?.note).toMatch(/Its thread is made when its turn comes\. The user's Stop takes it out of the queue\.$/u)
  const sent = vi.spyOn(f.socket, 'watcherControl')
  expect(await f.stop(f.waiting.target)).toMatchObject({ status: 'refused', code: 'UNKNOWN_TARGET' })
  expect(sent).not.toHaveBeenCalled()
  expect(await f.there(f.waiting.receipt!.operationId)).toMatchObject({ deliveryState: 'queued' })
  expect(f.operation(f.waiting.receipt!.operationId).deliveryState).toBe('queued')
  expect(await f.refs()).toContain(f.landed)
})

it('refuses Watcher’s stop of a check waiting on a paired host when its Watcher was replaced while the stop was being admitted, leaving the check waiting (#1637)', async () => {
  const f = await waitingOnHost()
  // The host's own Watcher holds the stop between admitting it and acting on it; meanwhile the host hears of a newer
  // Watcher conversation on this desktop, so the old one's authority is gone.
  type HostWatcher = { view(): { remoteMasters?: { clientId: string; masterHostId: string; createdAt: string }[]; operations: { id: string; deliveryState: string }[] }
    options: { control: { watcherRecords: { update(update: (record: { remoteMasters?: { clientId: string; masterHostId: string; creationOperationId: string; createdAt: string }[] }) => void): Promise<void> } } } }
  const prototype = WatcherService.prototype as unknown as { stopQueuedCheck(this: HostWatcher, stop: unknown): Promise<boolean> }
  const original = prototype.stopQueuedCheck, reached = deferred<HostWatcher>(), held = deferred<void>()
  vi.spyOn(prototype, 'stopQueuedCheck').mockImplementation(async function (this: HostWatcher, stop) { reached.resolve(this); await held.promise; return original.call(this, stop) })
  const stopping = f.stop(f.waiting.target)
  const host = await reached.promise
  const master = f.watcher.state().current!
  await host.options.control.watcherRecords.update(record => {
    const later = new Date(Date.parse(master.createdAt) + 60_000).toISOString()
    const retained = record.remoteMasters?.find(item => item.clientId === f.pairing.clientId && item.masterHostId === master.target.hostId)
    if (retained) { retained.createdAt = later; retained.creationOperationId = randomUUID() }
    else (record.remoteMasters ??= []).push({ clientId: f.pairing.clientId, masterHostId: master.target.hostId, creationOperationId: randomUUID(), createdAt: later })
  })
  held.resolve()
  expect(await stopping).toMatchObject({ status: 'refused', code: 'NOT_CURRENT_WATCHER' })
  // The check still waits there, and its branch stays.
  expect(host.view().operations.find(item => item.id === f.waiting.receipt!.operationId)?.deliveryState).toBe('queued')
  expect(await f.refs()).toContain(f.landed)
})

it('stops a check waiting on a paired host whose start’s answer was lost, once reconciling reads it queued: it never starts, and its branch goes once (#1637)', async () => {
  const f = await fromBranch()
  await writeFile(join(f.local.path, 'new.txt'), 'new\n')
  vi.spyOn(f.socket, 'supportsWatcherCheckQueue', 'get').mockReturnValue(true)
  const first = watcherToolSchemas.start_thread.output.parse(await f.watcher.invoke(f.id, 'start_thread', { ...f.start(), title: 'Synthetic first remote check', testRun: true }))
  if (first.status !== 'ok' || !('target' in first)) throw new Error('first-refused')
  await expect.poll(() => f.socket.shell().host.threads.some(thread => thread.id === first.target.threadId)).toBe(true)
  const refs = async () => (await git('git', ['-C', f.project.path, 'for-each-ref', '--format=%(refname)', 'refs/sotto'])).stdout.trim()
  const before = new Set((await refs()).split('\n'))
  // The host queues the second check, and its answer is lost on the way back.
  const control = f.socket.watcherControl.bind(f.socket)
  vi.spyOn(f.socket, 'watcherControl').mockImplementationOnce(async (...args) => { await control(...args); throw new Error('synthetic lost answer') })
  const lost = watcherToolSchemas.start_thread.output.parse(await f.watcher.invoke(f.id, 'start_thread', { ...f.onThisComputer(), machine: f.pairing.hostId,
    title: 'Synthetic lost remote check', workingCopy: { kind: 'new-worktree' }, fromThread: f.fromThread, testRun: true }))
  expect(lost).toMatchObject({ status: 'refused', code: 'DELIVERY_UNCERTAIN' })
  const operationId = lost.receipt!.operationId, target = lost.receipt!.target
  const landed = (await refs()).split('\n').filter(ref => ref && !before.has(ref))
  expect(landed).toHaveLength(1)
  // Reconciling reads the host's receipt: the check waits there.
  await vi.waitFor(() => expect(f.control.watcherRecords.copy().operations.find(item => item.id === operationId)?.deliveryState).toBe('queued'), { timeout: 10_000 })
  const forget = vi.spyOn(DesktopBranchMoves.prototype, 'forget')
  expect(await f.watcher.invoke(f.id, 'stop_thread', { requestId: f.requestId, retryKey: randomUUID(), target })).toMatchObject({ status: 'ok', stopRequested: true })
  await vi.waitFor(() => expect(f.watcher.outcomeOf(f.control.watcherRecords.copy().operations.find(item => item.id === operationId)!)).toBe('stopped'))
  await expect.poll(refs, { timeout: 10_000 }).not.toContain(landed[0])
  // The check ahead ends; a check asked after the stopped one is made, and the stopped one never is.
  const third = watcherToolSchemas.start_thread.output.parse(await f.watcher.invoke(f.id, 'start_thread', { ...f.start(), title: 'Synthetic third remote check', testRun: true }))
  if (third.status !== 'ok' || !('target' in third)) throw new Error('third-refused')
  expect(third.check?.ahead).toBe(1)
  const native = (await remote.native.snapshot()).threads.find(item => item.title === 'Synthetic first remote check')!
  const brief = native.messages.find(message => message.role === 'user')!
  remote.native.event({ type: 'ready', threadId: native.id, text: 'Synthetic verdict: passed',
    activities: markTurnActivity([], { provider: 'codex', turnId: brief.id, status: 'completed' }) })
  await f.socket.command({ type: 'refresh', provider: 'codex' })
  await expect.poll(() => f.socket.shell().host.threads.some(thread => thread.id === third.target.threadId), { timeout: 5_000 }).toBe(true)
  expect(f.socket.shell().host.threads.some(thread => thread.id === target.threadId)).toBe(false)
  expect(forget).toHaveBeenCalledTimes(1)
})

// ADR-0073, November 12, 2026, and Bug Bot on #2519, L3: add_project on a paired machine runs that machine's own
// create-project, and an add whose answer never came back may have happened there.
it('makes a project with Git on a paired machine that start_thread uses, and says an unanswered add may have happened', async () => {
  const f = await master()
  const path = join(remote.root, 'Fresh Index')
  const made = await f.call('add_project', { requestId: f.requestId, retryKey: randomUUID(), hostId: f.pairing.hostId, path, newFolder: true, gitInit: true })
  if (made.status !== 'ok') throw new Error(made.message)
  expect(made).toMatchObject({ folderMade: true, gitInitialized: true, alreadyAdded: false, project: { target: { hostId: f.pairing.hostId }, displayRoot: path } })
  expect((await stat(join(path, '.git'))).isDirectory()).toBe(true)
  expect(await f.call('start_thread', { ...f.start(), project: made.project.target })).toMatchObject({ status: 'ok' })
  vi.spyOn(f.socket, 'command').mockRejectedValueOnce(new HostRequestUnanswered('Synthetic closed connection', 'closed'))
  expect(await f.call('add_project', { requestId: f.requestId, retryKey: randomUUID(), hostId: f.pairing.hostId, path: join(remote.root, 'Lost'), newFolder: true }))
    .toMatchObject({ status: 'refused', code: 'DELIVERY_UNCERTAIN', retryable: true, message: expect.stringContaining('list_projects') })
})

it('discovers qualified Antigravity Neon on a paired host past 100 earlier ready models, starts it with exact first prompt delivery, and preserves retry receipts', async () => {
  const antigravity = await antigravityFixture(undefined, 10_000)
  cleanups.push(antigravity.cleanup)
  await antigravity.script({ newModels: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon', thinking: ['low', 'high'] }] })
  // Populate >100 ready models ahead of Antigravity on the paired host to exercise both socket qualification and 100-row starvation together.
  const manyClaude = new FakeProviderHost({
    ...EMPTY_AGENT_HOST, name: 'Claude Code', version: '1', connected: true,
    capabilities: { ...EMPTY_AGENT_HOST.capabilities, projects: true, threads: true, submit: true, observe: true, questions: true, permissions: true, interrupt: true },
    models: Array.from({ length: 105 }, (_, index) => ({ id: `claude-model-${index}`, name: `Claude Model ${index}`, provider: 'Claude Code', ready: true,
      runtimeModes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'] })),
  })
  await remote.host.close()
  remote.host = await startFixtureHeadlessHost({ dataDirectory: remote.root, port: 0, providers: { codex: remote.native, claude: manyClaude, antigravity: antigravity.adapter } })
  remote.url = 'http://127.0.0.1:' + remote.host.descriptor!.port

  const f = await master()
  await allowAnswers(f, true)
  await f.control.commandShell({ type: 'configure', patch: { newThreadRuntimeMode: 'full-access' } })
  await f.socket.command({ type: 'connect', provider: 'claude' })
  await f.socket.command({ type: 'connect', provider: 'antigravity' })
  const neonId = 'native:antigravity:model:gemini-4-neon'
  await expect.poll(() => f.socket.shell().host.models.some(item => item.id === neonId && item.ready)).toBe(true)
  expect(f.socket.shell().host.models.some(item => item.providerId === 'antigravity' && item.id.includes('claude'))).toBe(false)

  const antigravityPath = join(remote.root, 'antigravity-worker-project')
  await mkdir(antigravityPath, { recursive: true })
  await f.socket.command({ type: 'create-project', provider: 'antigravity', title: 'Antigravity remote project', path: antigravityPath, useExisting: true })
  await expect.poll(() => f.socket.shell().host.projects.some(item => item.path === antigravityPath)).toBe(true)
  const remoteProject = f.socket.shell().host.projects.find(item => item.path === antigravityPath)!

  const all = await f.call('list_projects', { hostId: f.pairing.hostId, includeModels: true })
  if (all.status !== 'ok') throw new Error('list_projects refused')
  const discovered = all.workersByHost!.find(item => item.hostId === f.pairing.hostId)!
  expect(discovered.workers).toHaveLength(100)
  expect(discovered.workers.some(item => item.provider === 'antigravity' && item.modelId === neonId)).toBe(true)

  const narrowed = await f.call('list_projects', { hostId: f.pairing.hostId, includeModels: true, provider: 'antigravity' })
  if (narrowed.status !== 'ok') throw new Error('narrowed list_projects refused')
  expect(narrowed.workersByHost!.find(item => item.hostId === f.pairing.hostId)!.workers.every(item => item.provider === 'antigravity')).toBe(true)

  const retryKey = randomUUID()
  const firstPrompt = 'Synthetic paired host Neon prompt.'
  const startInput = {
    requestId: f.requestId, retryKey, project: { hostId: f.pairing.hostId, projectId: remoteProject.id },
    modelId: neonId, title: 'Paired Neon worker', workingCopy: { kind: 'shared' as const },
    sharedReason: 'Synthetic paired host test folder.', firstPrompt,
  }
  const started = await f.call('start_thread', startInput)
  if (started.status !== 'ok' || !('target' in started)) throw new Error(`paired Neon refused: ${started.status === 'refused' ? started.message : ''}`)
  expect(started.effectiveChoices.modelId).toBe(neonId)
  await expect.poll(async () => (await antigravity.requests()).filter(record => record.method === 'session/prompt').length).toBe(1)
  const sent = (await antigravity.requests()).find(record => record.method === 'session/prompt')!
  expect(JSON.stringify(sent.params?.prompt)).toContain(firstPrompt)

  const retry = await f.call('start_thread', startInput)
  expect(retry).toEqual(started)
  expect((await antigravity.requests()).filter(record => record.method === 'session/prompt')).toHaveLength(1)
}, 90_000)

it('strips local-only parked flags when syncing standing watches to a paired host', async () => {
  const f = await master()
  const started = await f.call('start_thread', f.start())
  if (started.status !== 'ok' || !('target' in started)) throw new Error('start refused')
  const parked = await f.tools.call(f.id, 'park_thread', { target: started.target, parked: true })
  expect(parked.structuredContent).toEqual({ status: 'ok', target: started.target, parked: true })
  const reads = vi.spyOn(f.socket, 'watcherRead')
  // A watch on a paired host syncs standingWatches over socket without sending `parked` (rejected by strict v1 schema).
  await f.watcher.watchThread({ target: started.target })
  const sentWatches = reads.mock.calls.flatMap(call => (call[0] as { standingWatches?: Record<string, unknown>[] }).standingWatches ?? [])
  expect(sentWatches.every(watch => !('parked' in watch))).toBe(true)
})
