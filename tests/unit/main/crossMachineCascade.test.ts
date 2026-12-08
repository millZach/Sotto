// @vitest-environment node
// #1316 part 3 (Owl `cross-machine-work`): the window's Stop, Settle and Restore of a thread reach the threads it delegated
// to on other machines, and Stop says which working ones it could not reach, naming each machine.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DesktopHostRouter, type DesktopHostConnection } from '../../../src/main/hosts/desktopHostRouter'
import { CascadedSettles, SETTLE_CASCADE_SKEW_MS, childActiveAfterSettle, childSettledWithParent, settledWithParent, stopUnreachedWords } from '../../../src/main/hosts/crossMachineCascade'
import { emptyDesktopState } from '../../../src/main/hosts/inactiveLocalHost'
import { desktopWindowClient } from '../../../src/main/agents/hostService'
import { hostEntityKey } from '../../../src/shared/clientIdentity'
import { noteThreadsReplaced } from '../../../src/shared/threadListPatches'
import type { AgentCommand, AgentState, AgentThread } from '../../../src/shared/agents'
import type { StopLeft } from '../../../src/main/agents/delegationRelayHost'
import { HostConnectionError, HostRequestUnanswered } from '../../../src/main/agents/socketHostService'

const LOCAL = '11111111-1111-4111-8111-111111111111', FORGE = '22222222-2222-4222-8222-222222222222', MAC = '33333333-3333-4333-8333-333333333333'
const SETTLED_AT = '2026-10-28T10:00:00.000Z'

/**
 * A host with these threads. Given `stamp`, its Settle and Restore move a thread as the host's own would, settling it at its
 * own clock's time; without, they change nothing.
 */
function host(hostId: string, kind: 'local' | 'remote', name: string, threads: Partial<AgentThread>[], stamp?: () => string) {
  const state = emptyDesktopState(hostId)
  state.host.connected = true; state.connection = 'connected'
  state.host.projects = [{ id: 'project', title: 'Project', path: '/repo' }]
  state.host.threads = threads.map(thread => ({ projectId: 'project', title: 'Task', modelId: '', status: 'idle', messages: [], requests: [], id: 'thread', ...thread }) as AgentThread)
  const listeners = new Set<(next: AgentState) => void>()
  const emit = () => { for (const listener of listeners) listener(state) }
  const command = vi.fn(async (input: AgentCommand) => {
    if (stamp && (input.type === 'settle-thread' || input.type === 'restore-thread')) {
      const prevHost = state.host
      const idx = state.host.threads.findIndex(thread => thread.id === input.threadId)
      if (idx >= 0) {
        const nextThreads = state.host.threads.slice()
        const thread = nextThreads[idx]!
        nextThreads[idx] = { ...thread, workspaceSettledAt: input.type === 'settle-thread' ? thread.workspaceSettledAt ?? stamp() : null }
        state.host = { ...state.host, threads: nextThreads }
        noteThreadsReplaced(state.host, prevHost, [idx])
      }
    } else if (stamp && (input.type === 'settle-project' || input.type === 'restore-project')) {
      state.host = {
        ...state.host,
        projects: state.host.projects.map(project => project.id !== input.projectId ? project
          : { ...project, workspaceSettledAt: input.type === 'settle-project' ? project.workspaceSettledAt ?? stamp() : null }),
      }
    }
    return state
  })
  let available = true
  const connection: DesktopHostConnection = { hostId, name, kind, available: () => available, ...kind === 'remote' ? { clientId: 'desktop-a' } : {},
    service: {
      shell: () => state,
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      command,
    },
    detail: async threadId => ({ threadId, revision: 1, messages: [] }), observe: async () => undefined, preview: () => null }
  const updateThread = (threadId: string, patch: Partial<AgentThread>, withPatchNote = true) => {
    const prevHost = state.host
    const idx = state.host.threads.findIndex(thread => thread.id === threadId)
    if (idx < 0) return
    const nextThreads = state.host.threads.slice()
    nextThreads[idx] = { ...nextThreads[idx]!, ...patch }
    state.host = { ...state.host, threads: nextThreads }
    if (withPatchNote) noteThreadsReplaced(state.host, prevHost, [idx])
    emit()
  }
  const updateProject = (projectId: string, settledAt: string | null) => {
    state.host = { ...state.host, projects: state.host.projects.map(project => project.id !== projectId ? project : { ...project, workspaceSettledAt: settledAt }) }
    emit()
  }
  return { state, command, connection, emit, updateThread, updateProject, away: () => { available = false }, back: () => { available = true } }
}
/** A thread on this computer that delegated a check to forge, which delegated in turn to the Mac through the relay. */
function machines(crossMachineWork = true, parent: Partial<AgentThread> = {}, children: { forge?: Partial<AgentThread>; mac?: Partial<AgentThread> } = {},
  options: ConstructorParameters<typeof DesktopHostRouter>[1] = {}, stamps: { local?: () => string; forge?: () => string; mac?: () => string } = {}) {
  const router = new DesktopHostRouter(emptyDesktopState, { crossMachineWork, ...options })
  const local = host(LOCAL, 'local', 'This computer', [{ id: 'parent', status: 'running', ...parent }], stamps.local)
  const forge = host(FORGE, 'remote', 'forge', [{ id: 'check', status: 'running', delegatedBy: 'relay:desktop-a:parent', ...children.forge }], stamps.forge)
  const mac = host(MAC, 'remote', 'the Mac', [{ id: 'mac-check', status: 'running', delegatedBy: `relay:desktop-a:${hostEntityKey(FORGE, 'check')}`, ...children.mac }], stamps.mac)
  for (const item of [local, forge, mac]) router.add(item.connection)
  return { router, local, forge, mac }
}
const parentKey = hostEntityKey(LOCAL, 'parent')

describe('Stop, Settle and Restore across machines', () => {
  it('names each machine it could not reach, with how many working threads it left there', async () => {
    const { router, forge, mac } = machines()
    try {
      // Every machine connected: delegation stops them there, and the window says nothing more.
      expect((await router.command({ type: 'interrupt', threadId: parentKey }, desktopWindowClient())).error).toBeNull()
      forge.away(); mac.away()
      const result = await router.command({ type: 'interrupt', threadId: parentKey }, desktopWindowClient())
      expect(result.error).toBe('Sotto couldn\'t stop 1 delegated thread on forge, because forge isn\'t connected. Sotto couldn\'t stop 1 delegated thread on the Mac, because the Mac isn\'t connected. '
        + 'They may still be working there. Open them from Tools › Agents and stop them once their machine is back.')
      // The window's Stop goes to the thread's own machine alone; delegation reaches the rest.
      expect(forge.command).not.toHaveBeenCalled()
    } finally { router.dispose() }
  })

  it('keys each child under the thread that delegated to it, on whichever machine, only for this desktop\'s own callers', () => {
    const { router } = machines()
    try {
      expect(router.get().host.threads.map(thread => [thread.id, thread.delegatedBy])).toEqual([[parentKey, undefined],
        [hostEntityKey(FORGE, 'check'), parentKey], [hostEntityKey(MAC, 'mac-check'), hostEntityKey(FORGE, 'check')]])
    } finally { router.dispose() }
    // Another desktop's thread of the same ID is not this one's: its child stays keyed under its own host.
    const other = machines(true, {}, { forge: { delegatedBy: 'relay:desktop-b:parent' } })
    try {
      expect(other.router.get().host.threads.find(thread => thread.id === hostEntityKey(FORGE, 'check'))?.delegatedBy).toBe(hostEntityKey(FORGE, 'relay:desktop-b:parent'))
    } finally { other.router.dispose() }
  })

  it('says, once the cancels answer, which delegated threads it did not see stop, by machine', async () => {
    let answer: (left: StopLeft[]) => void = () => undefined
    const stopsLeft = vi.fn((_threadId: string) => { void _threadId; return new Promise<readonly StopLeft[]>(resolve => { answer = resolve }) })
    const { router, forge, mac } = machines(true, {}, {}, { stopsLeft })
    try {
      mac.away()
      const unreached = 'Sotto couldn\'t stop 1 delegated thread on the Mac, because the Mac isn\'t connected. It may still be working there. Open it from Tools › Agents and stop it once its machine is back.'
      // What the window already knows is said at once; the thread's own delegation is asked what its cancels left.
      expect((await router.command({ type: 'interrupt', threadId: parentKey }, desktopWindowClient())).error).toBe(unreached)
      expect(stopsLeft).toHaveBeenCalledWith('parent')
      const published: (string | null | undefined)[] = []
      router.subscribe(state => { published.push(state.error) })
      // Forge's cancel went, but its answer was lost as forge dropped: it may have stopped, so it is not said to be unreached.
      // The Mac's thread is counted once.
      forge.away()
      answer([{ machine: 'forge', hostId: FORGE, thread: 'check', reason: 'unconfirmed' }, { machine: 'the Mac', hostId: MAC, thread: 'mac-check', reason: 'away' }])
      await vi.waitFor(() => expect(published).toHaveLength(1))
      expect(published[0]).toBe(`${unreached} Sotto couldn't confirm that 1 delegated thread on forge stopped. It may still be working there. Open it from Tools › Agents to see where it stands.`)
      expect(forge.command).not.toHaveBeenCalled()
    } finally { router.dispose() }
    // A Stop whose cancels all answered says nothing more; a thread on another machine's Stop is that machine's to account for.
    const quiet = machines(true, {}, {}, { stopsLeft: () => Promise.resolve([]) })
    try {
      expect((await quiet.router.command({ type: 'interrupt', threadId: parentKey }, desktopWindowClient())).error).toBeNull()
      const asked = vi.fn(() => Promise.resolve([]))
      const elsewhere = machines(true, {}, {}, { stopsLeft: asked })
      try {
        await elsewhere.router.command({ type: 'interrupt', threadId: hostEntityKey(FORGE, 'check') }, desktopWindowClient())
        expect(asked).not.toHaveBeenCalled()
      } finally { elsewhere.router.dispose() }
    } finally { quiet.router.dispose() }
  })

  it('says nothing of a thread that was not working when last read', async () => {
    const { router, forge } = machines(true, {}, { forge: { status: 'idle' }, mac: { status: 'idle' } })
    try {
      forge.away()
      expect((await router.command({ type: 'interrupt', threadId: parentKey }, desktopWindowClient())).error).toBeNull()
    } finally { router.dispose() }
  })

  it('settles the open ones on their own machines as the thread goes from open to settled, and restores those settled with it', async () => {
    const { router, forge, mac } = machines()
    try {
      await router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      expect(forge.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'check' }, desktopWindowClient())
      expect(mac.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'mac-check' }, desktopWindowClient())
    } finally { router.dispose() }
    // Restoring it restores the one its settle settled, a few seconds apart on forge's clock. The Mac's thread was settled on
    // its own a minute before, within the clocks' skew, so the settle left it and the restore does too.
    const clocks = { local: () => SETTLED_AT, forge: () => '2026-10-28T10:00:03.000Z', mac: () => '2026-10-28T10:00:05.000Z' }
    const settled = machines(true, { status: 'idle' }, { mac: { workspaceSettledAt: '2026-10-28T09:59:00.000Z' } }, {}, clocks)
    try {
      await settled.router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      expect(settled.forge.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'check' }, desktopWindowClient())
      expect(settled.mac.command).not.toHaveBeenCalled()
      // Settling one already settled moves none of them, as on one machine.
      await settled.router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      expect(settled.forge.command).toHaveBeenCalledTimes(1)
      await settled.router.command({ type: 'restore-thread', threadId: parentKey }, desktopWindowClient())
      expect(settled.forge.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'check' }, desktopWindowClient())
      expect(settled.mac.command).not.toHaveBeenCalled()
      expect(settled.router.get().error).toBeNull()
    } finally { settled.router.dispose() }
  })

  it('restores one its settle settled only while it is still settled with it', async () => {
    let forgeClock = '2026-10-28T10:00:03.000Z'
    const { router, forge } = machines(true, { status: 'idle' }, {}, {}, { local: () => SETTLED_AT, forge: () => forgeClock, mac: () => SETTLED_AT })
    try {
      await router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      // The user restored forge's thread, then settled it on its own an hour later: it keeps its own settle.
      forge.state.host.threads = forge.state.host.threads.map(thread => ({ ...thread, workspaceSettledAt: null }))
      forgeClock = '2026-10-28T11:00:00.000Z'
      await forge.connection.service.command({ type: 'settle-thread', threadId: 'check' }, desktopWindowClient())
      forge.command.mockClear()
      await router.command({ type: 'restore-thread', threadId: parentKey }, desktopWindowClient())
      expect(forge.command).not.toHaveBeenCalled()
    } finally { router.dispose() }
  })

  it('says which it could not settle, settles them with a later Settle, and restores them with the rest', async () => {
    const clocks = { local: () => SETTLED_AT, forge: () => '2026-10-28T10:00:40.000Z', mac: () => '2026-10-28T10:00:02.000Z' }
    const { router, forge, mac } = machines(true, { status: 'idle' }, {}, {}, clocks)
    try {
      forge.away()
      expect((await router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())).error)
        .toBe('Sotto couldn\'t settle 1 delegated thread on forge. Open it from Tools › Agents to settle it yourself.')
      expect(mac.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'mac-check' }, desktopWindowClient())
      expect(forge.command).not.toHaveBeenCalled()
      // Forge is back. Settle on the settled thread settles what the first one left open there, and nothing else again.
      forge.back()
      expect((await router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())).error).toBeNull()
      expect(forge.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'check' }, desktopWindowClient())
      expect(mac.command).toHaveBeenCalledTimes(1)
      await router.command({ type: 'restore-thread', threadId: parentKey }, desktopWindowClient())
      expect(forge.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'check' }, desktopWindowClient())
      expect(mac.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'mac-check' }, desktopWindowClient())
    } finally { router.dispose() }
  })

  it('leaves a thread it could not settle to itself once the user settles it there, and does not restore it', async () => {
    let forgeClock = '2026-10-28T10:00:02.000Z'
    const { router, forge } = machines(true, { status: 'idle' }, {}, {}, { local: () => SETTLED_AT, forge: () => forgeClock, mac: () => SETTLED_AT })
    try {
      forge.away()
      await router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      // Forge is back, and a minute later the user settles its thread there by hand: that settle is the user's own.
      forge.back()
      forgeClock = '2026-10-28T10:01:00.000Z'
      await forge.connection.service.command({ type: 'settle-thread', threadId: 'check' }, desktopWindowClient())
      forge.command.mockClear()
      await router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      await router.command({ type: 'restore-thread', threadId: parentKey }, desktopWindowClient())
      expect(forge.command).not.toHaveBeenCalled()
      expect(forge.state.host.threads[0]?.workspaceSettledAt).toBe('2026-10-28T10:01:00.000Z')
    } finally { router.dispose() }
  })

  it('keeps a settle whose answer was lost apart: never sent again, and restored only if it is seen settled with the thread', async () => {
    const clocks = { local: () => SETTLED_AT, forge: () => '2026-10-28T10:00:03.000Z', mac: () => SETTLED_AT }
    const lost = (applied: boolean) => {
      const made = machines(true, { status: 'idle' }, {}, {}, clocks)
      const apply = made.forge.command.getMockImplementation()!
      made.forge.command.mockImplementationOnce(async input => {
        if (applied) await apply(input)
        throw new HostConnectionError('The connection to forge closed.', 'disconnected')
      })
      return made
    }
    // The settle reached forge, but its answer did not come back.
    const landed = lost(true)
    try {
      expect((await landed.router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())).error)
        .toBe('Sotto couldn\'t settle 1 delegated thread on forge. Open it from Tools › Agents to settle it yourself.')
      await landed.router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      expect(landed.forge.command).toHaveBeenCalledTimes(1)
      await landed.router.command({ type: 'restore-thread', threadId: parentKey }, desktopWindowClient())
      expect(landed.forge.command).toHaveBeenLastCalledWith({ type: 'restore-thread', threadId: 'check' }, desktopWindowClient())
    } finally { landed.router.dispose() }
    // It did not reach forge: the thread is still open there, so nothing is sent again and the Restore leaves it.
    const dropped = lost(false)
    try {
      await dropped.router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      await dropped.router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      await dropped.router.command({ type: 'restore-thread', threadId: parentKey }, desktopWindowClient())
      expect(dropped.forge.command).toHaveBeenCalledTimes(1)
    } finally { dropped.router.dispose() }
  })

  it('takes a settle that never left this computer as never sent: a later Settle tries it again', async () => {
    const clocks = { local: () => SETTLED_AT, forge: () => '2026-10-28T10:00:03.000Z', mac: () => SETTLED_AT }
    const { router, forge } = machines(true, { status: 'idle' }, {}, {}, clocks)
    try {
      // The socket would not take the request, so it never reached forge.
      forge.command.mockImplementationOnce(async () => { throw new HostRequestUnanswered('The connection closed before Sotto could send this.', 'unsent') })
      expect((await router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())).error)
        .toBe('Sotto couldn\'t settle 1 delegated thread on forge. Open it from Tools › Agents to settle it yourself.')
      await router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      expect(forge.command).toHaveBeenCalledTimes(2)
      expect(forge.state.host.threads[0]?.workspaceSettledAt).toBe('2026-10-28T10:00:03.000Z')
      await router.command({ type: 'restore-thread', threadId: parentKey }, desktopWindowClient())
      expect(forge.command).toHaveBeenLastCalledWith({ type: 'restore-thread', threadId: 'check' }, desktopWindowClient())
    } finally { router.dispose() }
  })

  it('leaves a thread whose settle never left this computer to itself once the user settles it, even within the skew', async () => {
    let forgeClock = '2026-10-28T10:00:03.000Z'
    const { router, forge } = machines(true, { status: 'idle' }, {}, {}, { local: () => SETTLED_AT, forge: () => forgeClock, mac: () => SETTLED_AT })
    try {
      forge.command.mockImplementationOnce(async () => { throw new HostRequestUnanswered('The connection closed before Sotto could send this.', 'unsent') })
      await router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      // Thirty seconds later the user settles it by hand on forge: well within the two clocks' skew, and still the user's own.
      forgeClock = '2026-10-28T10:00:30.000Z'
      await forge.connection.service.command({ type: 'settle-thread', threadId: 'check' }, desktopWindowClient())
      forge.command.mockClear()
      await router.command({ type: 'restore-thread', threadId: parentKey }, desktopWindowClient())
      expect(forge.command).not.toHaveBeenCalled()
      expect(forge.state.host.threads[0]?.workspaceSettledAt).toBe('2026-10-28T10:00:30.000Z')
    } finally { router.dispose() }
  })

  it('says which it could not restore', async () => {
    const { router, mac } = machines(true, { status: 'idle' }, {}, {}, { local: () => SETTLED_AT, forge: () => SETTLED_AT, mac: () => SETTLED_AT })
    try {
      await router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      mac.away()
      expect((await router.command({ type: 'restore-thread', threadId: parentKey }, desktopWindowClient())).error)
        .toBe('Sotto couldn\'t restore 1 delegated thread on the Mac. Open it from Tools › Agents to restore it yourself.')
    } finally { router.dispose() }
  })

  it('keeps which it settled for a Restore after Sotto restarts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sotto-cascade-unit-'))
    try {
      const clocks = { local: () => SETTLED_AT, forge: () => SETTLED_AT, mac: () => SETTLED_AT }
      const before = new CascadedSettles(directory)
      await before.load()
      const first = machines(true, { status: 'idle' }, {}, { cascadedSettles: before }, clocks)
      await first.router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      first.router.dispose()
      const after = new CascadedSettles(directory)
      await after.load()
      expect([...after.of(parentKey)?.settled ?? []].sort()).toEqual([hostEntityKey(FORGE, 'check'), hostEntityKey(MAC, 'mac-check')])
      // The restarted window's Restore finds them, here with the threads as the first window left them.
      const second = machines(true, { status: 'idle', workspaceSettledAt: SETTLED_AT }, { forge: { workspaceSettledAt: SETTLED_AT }, mac: { workspaceSettledAt: SETTLED_AT } }, { cascadedSettles: after }, clocks)
      try {
        await second.router.command({ type: 'restore-thread', threadId: parentKey }, desktopWindowClient())
        expect(second.forge.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'check' }, desktopWindowClient())
        expect(after.of(parentKey)).toBeUndefined()
      } finally { second.router.dispose() }
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it('settles and restores a thread back on this computer that a thread on forge delegated to for it', async () => {
    // This computer's thread delegated a check to forge, which delegated a fix back to this computer: this computer's own
    // settle does not reach the fix, since its link runs through forge, and forge's does not either.
    const router = new DesktopHostRouter(emptyDesktopState, { crossMachineWork: true })
    const local = host(LOCAL, 'local', 'This computer', [{ id: 'parent' }, { id: 'fix', delegatedBy: hostEntityKey(FORGE, 'check') }, { id: 'own', delegatedBy: 'parent' }],
      () => SETTLED_AT)
    const forge = host(FORGE, 'remote', 'forge', [{ id: 'check', delegatedBy: 'relay:desktop-a:parent' }], () => '2026-10-28T10:00:04.000Z')
    for (const item of [local, forge]) router.add(item.connection)
    try {
      await router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      expect(forge.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'check' }, desktopWindowClient())
      expect(local.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'fix' }, desktopWindowClient())
      // A thread this computer's own thread delegated here is this computer's settle's to move, not the window's.
      expect(local.command).not.toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'own' }, desktopWindowClient())
      await router.command({ type: 'restore-thread', threadId: parentKey }, desktopWindowClient())
      expect(forge.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'check' }, desktopWindowClient())
      expect(local.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'fix' }, desktopWindowClient())
      expect(local.state.host.threads.find(thread => thread.id === 'fix')?.workspaceSettledAt).toBeNull()
    } finally { router.dispose() }
  })

  it('does none of it in stable', async () => {
    const { router, forge, mac } = machines(false)
    try {
      // Saved Owl links are kept as they are and keyed by their own host, as before: each child keeps its own row.
      const links = router.get().host.threads.map(thread => [thread.id, thread.delegatedBy])
      expect(links).toEqual([[parentKey, undefined], [hostEntityKey(FORGE, 'check'), hostEntityKey(FORGE, 'relay:desktop-a:parent')],
        [hostEntityKey(MAC, 'mac-check'), hostEntityKey(MAC, `relay:desktop-a:${hostEntityKey(FORGE, 'check')}`)]])
      expect(forge.state.host.threads[0]!.delegatedBy).toBe('relay:desktop-a:parent')
      forge.away(); mac.away()
      expect((await router.command({ type: 'interrupt', threadId: parentKey }, desktopWindowClient())).error).toBeNull()
      await router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      expect(forge.command).not.toHaveBeenCalled()
    } finally { router.dispose() }
  })

  it('writes only what it can read again: many threads below one, and a key too long left out', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sotto-cascade-unit-'))
    try {
      const before = new CascadedSettles(directory)
      await before.load()
      const many = Array.from({ length: 1_500 }, (_, index) => hostEntityKey(FORGE, `check-${index}`))
      await before.keep(hostEntityKey(LOCAL, 'other'), { settled: new Set([hostEntityKey(MAC, 'mac-check')]), left: new Set(), uncertain: new Set() })
      await before.keep(parentKey, { settled: new Set(many), left: new Set([hostEntityKey(FORGE, 'x'.repeat(700))]), uncertain: new Set() })
      const after = new CascadedSettles(directory)
      await after.load()
      expect(after.of(parentKey)?.settled.size).toBe(1_500)
      expect(after.of(parentKey)?.left.size).toBe(0)
      expect([...after.of(hostEntityKey(LOCAL, 'other'))?.settled ?? []]).toEqual([hostEntityKey(MAC, 'mac-check')])
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it('keeps a settled thread\'s record however many others are settled, until the thread is restored or deleted', async () => {
    const settles = new CascadedSettles()
    const record = { settled: new Set([hostEntityKey(MAC, 'mac-check')]), left: new Set<string>(), uncertain: new Set<string>() }
    for (let index = 0; index < 600; index++) await settles.keep(hostEntityKey(LOCAL, `parent-${index}`), record)
    expect(settles.of(hostEntityKey(LOCAL, 'parent-0'))).toBeDefined()
    await settles.forgetAll([hostEntityKey(LOCAL, 'parent-0'), hostEntityKey(LOCAL, 'never-settled')])
    expect(settles.of(hostEntityKey(LOCAL, 'parent-0'))).toBeUndefined()
    expect(settles.of(hostEntityKey(LOCAL, 'parent-1'))).toBeDefined()
    // A thread on a host that the window deletes takes its record with it.
    const { router, forge, mac } = machines(true, {}, { forge: { status: 'idle' } }, { cascadedSettles: settles }, { local: () => SETTLED_AT, forge: () => SETTLED_AT, mac: () => SETTLED_AT })
    try {
      Object.assign(forge.connection.service, { supportsThreadDelete: true })
      const checkKey = hostEntityKey(FORGE, 'check')
      await router.command({ type: 'settle-thread', threadId: checkKey }, desktopWindowClient())
      expect(mac.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'mac-check' }, desktopWindowClient())
      expect(settles.of(checkKey)).toBeDefined()
      await router.command({ type: 'delete-thread', threadId: checkKey }, desktopWindowClient())
      expect(forge.command).toHaveBeenLastCalledWith({ type: 'delete-thread', threadId: 'check' }, desktopWindowClient())
      expect(settles.of(checkKey)).toBeUndefined()
    } finally { router.dispose() }
  })

  it('words one thread on one machine, and allows the two clocks a little skew', () => {
    expect(stopUnreachedWords([{ name: 'forge', count: 1 }])).toBe('Sotto couldn\'t stop 1 delegated thread on forge, because forge isn\'t connected. '
      + 'It may still be working there. Open it from Tools › Agents and stop it once its machine is back.')
    expect(stopUnreachedWords([{ name: 'forge', count: 3 }])).toMatch(/^Sotto couldn't stop 3 delegated threads on forge/u)
    expect(settledWithParent(SETTLED_AT, new Date(Date.parse(SETTLED_AT) - SETTLE_CASCADE_SKEW_MS).toISOString())).toBe(true)
    expect(settledWithParent(SETTLED_AT, new Date(Date.parse(SETTLED_AT) + SETTLE_CASCADE_SKEW_MS + 1).toISOString())).toBe(false)
    expect(settledWithParent(null, SETTLED_AT)).toBe(false)
    expect(childSettledWithParent(SETTLED_AT, '2026-10-28T13:00:00.000Z', '2026-10-28T13:00:00.000Z')).toBe(true)
    expect(childSettledWithParent(SETTLED_AT, '2026-10-28T13:05:00.000Z', '2026-10-28T13:00:00.000Z')).toBe(false)
    expect(childActiveAfterSettle(Date.parse(SETTLED_AT) + SETTLE_CASCADE_SKEW_MS, SETTLED_AT)).toBe(false)
    expect(childActiveAfterSettle(Date.parse(SETTLED_AT) + SETTLE_CASCADE_SKEW_MS + 1, SETTLED_AT)).toBe(true)
  })

  it('cascades settles and restores triggered outside the window (Watcher, auto-settle, phone, reopen) across machines (#1726)', async () => {
    const clocks = { local: () => SETTLED_AT, forge: () => '2026-10-28T10:00:03.000Z', mac: () => '2026-10-28T10:00:04.000Z' }
    const { router, local, forge, mac } = machines(true, { status: 'idle' }, { forge: { status: 'idle' }, mac: { status: 'idle' } }, {}, clocks)
    try {
      // Simulate Watcher settle_thread / auto-settle / phone settle on local host (bypasses router.command).
      local.updateThread('parent', { workspaceSettledAt: SETTLED_AT })
      await vi.waitFor(() => {
        expect(forge.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'check' }, desktopWindowClient())
        expect(mac.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'mac-check' }, desktopWindowClient())
      })
      expect(router.get().error).toBeNull()
      // Simulate Watcher unsettle_thread / reopenThreadForWork / phone restore on local host.
      local.updateThread('parent', { workspaceSettledAt: null })
      await vi.waitFor(() => {
        expect(forge.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'check' }, desktopWindowClient())
        expect(mac.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'mac-check' }, desktopWindowClient())
      })
    } finally { router.dispose() }
  })

  it('cascades external settles on a remote host to delegated threads on other machines (#1726)', async () => {
    const clocks = { local: () => SETTLED_AT, forge: () => SETTLED_AT, mac: () => '2026-10-28T10:00:02.000Z' }
    const { router, forge, mac } = machines(true, { status: 'idle' }, { forge: { status: 'idle' }, mac: { status: 'idle' } }, {}, clocks)
    try {
      // Simulate auto-settle or phone settle of forge's thread without going through desktop window.
      forge.updateThread('check', { workspaceSettledAt: SETTLED_AT }, false)
      await vi.waitFor(() => {
        expect(mac.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'mac-check' }, desktopWindowClient())
      })
      forge.updateThread('check', { workspaceSettledAt: null }, false)
      await vi.waitFor(() => {
        expect(mac.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'mac-check' }, desktopWindowClient())
      })
    } finally { router.dispose() }
  })

  it('cascades project settle and restore across machines (#1726)', async () => {
    const clocks = { local: () => SETTLED_AT, forge: () => '2026-10-28T10:00:03.000Z', mac: () => '2026-10-28T10:00:05.000Z' }
    const { router, forge, mac } = machines(true, { status: 'idle' }, { forge: { status: 'idle' }, mac: { status: 'idle' } }, {}, clocks)
    try {
      await router.command({ type: 'settle-project', projectId: hostEntityKey(LOCAL, 'project') }, desktopWindowClient())
      expect(forge.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'check' }, desktopWindowClient())
      expect(mac.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'mac-check' }, desktopWindowClient())
      await router.command({ type: 'restore-project', projectId: hostEntityKey(LOCAL, 'project') }, desktopWindowClient())
      expect(forge.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'check' }, desktopWindowClient())
      expect(mac.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'mac-check' }, desktopWindowClient())
    } finally { router.dispose() }
  })

  it('reconciles previously unreached children on reconnect and restores them later despite a multi-hour clock gap (#1726)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sotto-cascade-reconnect-'))
    try {
      const forgeClock = '2026-10-28T13:00:00.000Z'
      const settles = new CascadedSettles(directory)
      await settles.load()
      const keepSpy = vi.spyOn(settles, 'keep')
      const { router, local, forge, mac } = machines(true, { status: 'idle' }, { forge: { status: 'idle' }, mac: { status: 'idle' } },
        { cascadedSettles: settles }, { local: () => SETTLED_AT, forge: () => forgeClock, mac: () => '2026-10-28T10:00:02.000Z' })
      try {
        // Forge is away while Watcher settles parent on local host.
        forge.away()
        local.updateThread('parent', { workspaceSettledAt: SETTLED_AT })
        await vi.waitFor(() => expect(mac.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'mac-check' }, desktopWindowClient()))
        expect(forge.command).not.toHaveBeenCalled()
        await vi.waitFor(() => expect(settles.of(parentKey)?.left.has(hostEntityKey(FORGE, 'check'))).toBe(true))
        // Three hours later forge reconnects: reconciliation settles check automatically and stores its exact stamp.
        forge.back()
        router.replace(forge.connection)
        await vi.waitFor(() => expect(forge.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'check' }, desktopWindowClient()))
        await vi.waitFor(() => expect(settles.of(parentKey)?.settledStamps?.get(hostEntityKey(FORGE, 'check'))).toBe(forgeClock))
        // CascadedSettles.keep updates memory before AtomicJsonStore.writeLatest finishes on disk (#3062):
        // wait for the in-flight keep() writes to settle before simulating a restart reload.
        await Promise.all(keepSpy.mock.results.map(result => result.type === 'return' ? result.value : undefined))
        // Verify exact stamp persists across restart and restores check even though 3 hours apart from parent's settle.
        const reloaded = new CascadedSettles(directory)
        await reloaded.load()
        expect(reloaded.of(parentKey)?.settledStamps?.get(hostEntityKey(FORGE, 'check'))).toBe(forgeClock)
        expect(reloaded.of(parentKey)?.parentSettledAt).toBe(SETTLED_AT)
        await router.command({ type: 'restore-thread', threadId: parentKey }, desktopWindowClient())
        expect(forge.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'check' }, desktopWindowClient())
        expect(mac.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'mac-check' }, desktopWindowClient())
      } finally { router.dispose() }
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it('reconciles settles made while no desktop was connected, skipping children with newer activity and not re-settling restored ones (#1726)', async () => {
    const settles = new CascadedSettles()
    const router = new DesktopHostRouter(emptyDesktopState, { crossMachineWork: true, cascadedSettles: settles })
    // Parent was settled at 10:00 while desktop was closed: staleChild last moved at 09:58 (reconcile), activeChild moved at 10:15 (keep open).
    const local = host(LOCAL, 'local', 'This computer', [{ id: 'parent', status: 'idle', workspaceSettledAt: SETTLED_AT }], () => SETTLED_AT)
    const forge = host(FORGE, 'remote', 'forge', [
      { id: 'stale-child', status: 'idle', delegatedBy: 'relay:desktop-a:parent', updatedAt: '2026-10-28T09:58:00.000Z' },
      { id: 'active-child', status: 'idle', delegatedBy: 'relay:desktop-a:parent', updatedAt: '2026-10-28T10:15:00.000Z' },
    ], () => '2026-10-28T11:00:00.000Z')
    try {
      router.add(local.connection)
      router.add(forge.connection)
      await vi.waitFor(() => expect(forge.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'stale-child' }, desktopWindowClient()))
      expect(forge.command).not.toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'active-child' }, desktopWindowClient())
      // User manually restores stale-child on forge, then forge reconnects: matching parentSettledAt prevents re-settling it.
      forge.updateThread('stale-child', { workspaceSettledAt: null })
      forge.command.mockClear()
      router.replace(forge.connection)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(forge.command).not.toHaveBeenCalled()
    } finally { router.dispose() }
  })

  it('restores cascaded children on reconnect when a parent was reopened while disconnected or while the child host was away (#1726)', async () => {
    const settles = new CascadedSettles()
    await settles.keep(parentKey, {
      settled: new Set([hostEntityKey(FORGE, 'check')]),
      left: new Set(),
      uncertain: new Set(),
      parentSettledAt: SETTLED_AT,
      settledStamps: new Map([[hostEntityKey(FORGE, 'check'), '2026-10-28T10:00:05.000Z']]),
    })
    const router = new DesktopHostRouter(emptyDesktopState, { crossMachineWork: true, cascadedSettles: settles })
    const local = host(LOCAL, 'local', 'This computer', [{ id: 'parent', status: 'idle', workspaceSettledAt: null }], () => SETTLED_AT)
    const forge = host(FORGE, 'remote', 'forge', [{ id: 'check', status: 'idle', delegatedBy: 'relay:desktop-a:parent', workspaceSettledAt: '2026-10-28T10:00:05.000Z' }], () => SETTLED_AT)
    try {
      router.add(local.connection)
      router.add(forge.connection)
      await vi.waitFor(() => expect(forge.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'check' }, desktopWindowClient()))
      await vi.waitFor(() => expect(settles.of(parentKey)).toBeUndefined())
    } finally { router.dispose() }
    // Parent reopened while desktop is connected and forge is away: un-restored forge child stays recorded and restores when forge reconnects.
    const liveSettles = new CascadedSettles()
    const live = machines(true, { status: 'idle' }, { forge: { status: 'idle' }, mac: { status: 'idle' } },
      { cascadedSettles: liveSettles }, { local: () => SETTLED_AT, forge: () => '2026-10-28T10:00:02.000Z', mac: () => '2026-10-28T10:00:03.000Z' })
    try {
      await live.router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      live.forge.command.mockClear(); live.mac.command.mockClear()
      live.forge.away()
      live.local.updateThread('parent', { workspaceSettledAt: null })
      await vi.waitFor(() => expect(live.mac.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'mac-check' }, desktopWindowClient()))
      expect(live.forge.command).not.toHaveBeenCalled()
      await vi.waitFor(() => expect([...liveSettles.of(parentKey)?.settled ?? []]).toEqual([hostEntityKey(FORGE, 'check')]))
      // Forge reconnects: reconciliation restores check and then forgets the record.
      live.forge.back()
      live.router.replace(live.forge.connection)
      await vi.waitFor(() => expect(live.forge.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'check' }, desktopWindowClient()))
      await vi.waitFor(() => expect(liveSettles.of(parentKey)).toBeUndefined())
    } finally { live.router.dispose() }
  })

  it('prefers conversation timestamps over metadata-only updatedAt when checking newer child activity (#1726)', async () => {
    const router = new DesktopHostRouter(emptyDesktopState, { crossMachineWork: true })
    const local = host(LOCAL, 'local', 'This computer', [{ id: 'parent', status: 'idle', workspaceSettledAt: SETTLED_AT }], () => SETTLED_AT)
    const forge = host(FORGE, 'remote', 'forge', [
      { id: 'refreshed-child', status: 'idle', delegatedBy: 'relay:desktop-a:parent', updatedAt: '2026-10-28T10:30:00.000Z', summary: { messageCount: 1, activityCount: 0, lastMessageAt: '2026-10-28T09:55:00.000Z' } },
    ], () => '2026-10-28T11:00:00.000Z')
    try {
      router.add(local.connection)
      router.add(forge.connection)
      await vi.waitFor(() => expect(forge.command).toHaveBeenCalledWith({ type: 'settle-thread', threadId: 'refreshed-child' }, desktopWindowClient()))
    } finally { router.dispose() }
  })

  it('records parentSettledAt on a no-op reconcile so manually restoring an already-settled child is not undone on a later reconnect (L1)', async () => {
    const settles = new CascadedSettles()
    const router = new DesktopHostRouter(emptyDesktopState, { crossMachineWork: true, cascadedSettles: settles })
    const local = host(LOCAL, 'local', 'This computer', [{ id: 'parent', status: 'idle', workspaceSettledAt: SETTLED_AT }], () => SETTLED_AT)
    const forge = host(FORGE, 'remote', 'forge', [
      { id: 'check', status: 'idle', delegatedBy: 'relay:desktop-a:parent', workspaceSettledAt: '2026-10-28T09:58:00.000Z', updatedAt: '2026-10-28T09:57:00.000Z' },
    ], () => '2026-10-28T11:00:00.000Z')
    try {
      router.add(local.connection)
      router.add(forge.connection)
      await vi.waitFor(() => expect(settles.of(parentKey)?.parentSettledAt).toBe(SETTLED_AT))
      expect(forge.command).not.toHaveBeenCalled()
      // User manually restores check on forge (without sending new turns), then forge reconnects.
      forge.updateThread('check', { workspaceSettledAt: null })
      router.replace(forge.connection)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(forge.command).not.toHaveBeenCalled()
      expect(forge.state.host.threads[0]?.workspaceSettledAt).toBeNull()
    } finally { router.dispose() }
  })

  it('does not settle a previously left child on reconnect if it is running or has newer work past clock skew (L2)', async () => {
    // Running left child stays open and leaves record.left on reconnect.
    const runningSettles = new CascadedSettles()
    const running = machines(true, { status: 'idle' }, { forge: { status: 'idle', updatedAt: '2026-10-28T09:58:00.000Z' }, mac: { status: 'idle' } },
      { cascadedSettles: runningSettles }, { local: () => SETTLED_AT, forge: () => '2026-10-28T10:00:05.000Z', mac: () => '2026-10-28T10:00:02.000Z' })
    try {
      running.forge.away()
      await running.router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      expect(runningSettles.of(parentKey)?.left.has(hostEntityKey(FORGE, 'check'))).toBe(true)
      running.forge.updateThread('check', { status: 'running' })
      running.forge.back()
      running.router.replace(running.forge.connection)
      await vi.waitFor(() => expect(runningSettles.of(parentKey)?.left.has(hostEntityKey(FORGE, 'check'))).toBe(false))
      expect(running.forge.command).not.toHaveBeenCalled()
    } finally { running.router.dispose() }

    // Left child with newer conversation activity past skew stays open and leaves record.left on reconnect.
    const activeSettles = new CascadedSettles()
    const active = machines(true, { status: 'idle' }, { forge: { status: 'idle', updatedAt: '2026-10-28T09:58:00.000Z' }, mac: { status: 'idle' } },
      { cascadedSettles: activeSettles }, { local: () => SETTLED_AT, forge: () => '2026-10-28T10:00:05.000Z', mac: () => '2026-10-28T10:00:02.000Z' })
    try {
      active.forge.away()
      await active.router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      expect(activeSettles.of(parentKey)?.left.has(hostEntityKey(FORGE, 'check'))).toBe(true)
      active.forge.updateThread('check', { summary: { messageCount: 2, activityCount: 0, lastMessageAt: '2026-10-28T10:15:00.000Z' } })
      active.forge.back()
      active.router.replace(active.forge.connection)
      await vi.waitFor(() => expect(activeSettles.of(parentKey)?.left.has(hostEntityKey(FORGE, 'check'))).toBe(false))
      expect(active.forge.command).not.toHaveBeenCalled()
    } finally { active.router.dispose() }
  })

  it('preserves pending restores across a fresh Settle made while the child host is away (L3)', async () => {
    let localClock = SETTLED_AT
    const settles = new CascadedSettles()
    const { router, forge, mac } = machines(true, { status: 'idle' }, { forge: { status: 'idle' }, mac: { status: 'idle' } },
      { cascadedSettles: settles }, { local: () => localClock, forge: () => '2026-10-28T10:00:02.000Z', mac: () => '2026-10-28T10:00:03.000Z' })
    try {
      await router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      forge.command.mockClear(); mac.command.mockClear()
      // Restore while forge is away: mac restores, forge stays owed a Restore in the record.
      forge.away()
      await router.command({ type: 'restore-thread', threadId: parentKey }, desktopWindowClient())
      expect(mac.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'mac-check' }, desktopWindowClient())
      expect([...settles.of(parentKey)?.settled ?? []]).toEqual([hostEntityKey(FORGE, 'check')])
      // Hours later, before forge returns, settle parent again (fresh Settle: beforeSettledAt === null).
      localClock = '2026-10-28T14:00:00.000Z'
      await router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      expect(settles.of(parentKey)?.settled.has(hostEntityKey(FORGE, 'check'))).toBe(true)
      expect(settles.of(parentKey)?.settledStamps?.get(hostEntityKey(FORGE, 'check'))).toBe('2026-10-28T10:00:02.000Z')
      // Forge reconnects and parent is restored: forge's child still restores via its preserved stamp.
      forge.back()
      router.replace(forge.connection)
      await router.command({ type: 'restore-thread', threadId: parentKey }, desktopWindowClient())
      expect(forge.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'check' }, desktopWindowClient())
      expect(settles.of(parentKey)).toBeUndefined()
    } finally { router.dispose() }
  })

  it('reads fresh child state when a Restore is queued behind an in-flight Settle (L4)', async () => {
    const settles = new CascadedSettles()
    const { router, forge, mac } = machines(true, { status: 'idle' }, { forge: { status: 'idle' }, mac: { status: 'idle' } },
      { cascadedSettles: settles }, { local: () => SETTLED_AT, forge: () => '2026-10-28T10:00:03.000Z', mac: () => '2026-10-28T10:00:04.000Z' })
    const unsubscribe = router.subscribe(() => undefined)
    try {
      const applyForge = forge.command.getMockImplementation()!
      let releaseForgeSettle!: () => void
      const forgeSettleStarted = new Promise<void>(resolve => {
        forge.command.mockImplementationOnce(async input => {
          resolve()
          await new Promise<void>(done => { releaseForgeSettle = done })
          return applyForge(input)
        })
      })
      const settlePromise = router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      await forgeSettleStarted
      // Queue Restore while Settle's remote call to forge is still in flight.
      const restorePromise = router.command({ type: 'restore-thread', threadId: parentKey }, desktopWindowClient())
      releaseForgeSettle()
      await Promise.all([settlePromise, restorePromise])
      expect(forge.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'check' }, desktopWindowClient())
      expect(mac.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'mac-check' }, desktopWindowClient())
      expect(forge.state.host.threads[0]?.workspaceSettledAt).toBeNull()
      expect(settles.of(parentKey)).toBeUndefined()
    } finally { unsubscribe(); router.dispose() }
  })

  it('replays an external Restore or Settle that arrives while that parent cascade is in flight (L5)', async () => {
    const settles = new CascadedSettles()
    const { router, local, forge, mac } = machines(true, { status: 'idle' }, { forge: { status: 'idle' }, mac: { status: 'idle' } },
      { cascadedSettles: settles }, { local: () => SETTLED_AT, forge: () => '2026-10-28T10:00:03.000Z', mac: () => '2026-10-28T10:00:04.000Z' })
    try {
      const applyForge = forge.command.getMockImplementation()!
      let releaseForgeSettle!: () => void
      const forgeSettleStarted = new Promise<void>(resolve => {
        forge.command.mockImplementationOnce(async input => {
          resolve()
          await new Promise<void>(done => { releaseForgeSettle = done })
          return applyForge(input)
        })
      })
      const settlePromise = router.command({ type: 'settle-thread', threadId: parentKey }, desktopWindowClient())
      await forgeSettleStarted
      // While desktop Settle cascade holds activeCascades for parent, phone/Watcher restores parent externally.
      local.updateThread('parent', { workspaceSettledAt: null })
      releaseForgeSettle()
      await settlePromise
      await vi.waitFor(() => {
        expect(forge.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'check' }, desktopWindowClient())
        expect(mac.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'mac-check' }, desktopWindowClient())
      })
      expect(forge.state.host.threads[0]?.workspaceSettledAt).toBeNull()
      await vi.waitFor(() => expect(settles.of(parentKey)).toBeUndefined())
    } finally { router.dispose() }
  })

  it('restores settled keys from a pre-#1726 record lacking parentSettledAt when the parent reopened while disconnected (N3)', async () => {
    const settles = new CascadedSettles()
    await settles.keep(parentKey, {
      settled: new Set([hostEntityKey(FORGE, 'check')]),
      left: new Set(),
      uncertain: new Set([hostEntityKey(MAC, 'mac-check')]),
    })
    const router = new DesktopHostRouter(emptyDesktopState, { crossMachineWork: true, cascadedSettles: settles })
    const local = host(LOCAL, 'local', 'This computer', [{ id: 'parent', status: 'idle', workspaceSettledAt: null }], () => SETTLED_AT)
    const forge = host(FORGE, 'remote', 'forge', [{ id: 'check', status: 'idle', delegatedBy: 'relay:desktop-a:parent', workspaceSettledAt: '2026-10-28T10:00:05.000Z' }], () => SETTLED_AT)
    const mac = host(MAC, 'remote', 'the Mac', [{ id: 'mac-check', status: 'idle', delegatedBy: `relay:desktop-a:${hostEntityKey(FORGE, 'check')}`, workspaceSettledAt: '2026-10-28T10:00:05.000Z' }], () => SETTLED_AT)
    try {
      router.add(local.connection)
      router.add(forge.connection)
      router.add(mac.connection)
      await vi.waitFor(() => expect(forge.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'check' }, desktopWindowClient()))
      expect(mac.command).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(settles.of(parentKey)).toBeUndefined())
    } finally { router.dispose() }
  })

  it('keeps recorded children when a parent is restored before their remote host has connected after restart (#1726)', async () => {
    const settles = new CascadedSettles()
    await settles.keep(parentKey, {
      settled: new Set([hostEntityKey(FORGE, 'check')]),
      left: new Set(),
      uncertain: new Set(),
      parentSettledAt: SETTLED_AT,
      settledStamps: new Map([[hostEntityKey(FORGE, 'check'), '2026-10-28T10:00:05.000Z']]),
    })
    const router = new DesktopHostRouter(emptyDesktopState, { crossMachineWork: true, cascadedSettles: settles })
    const local = host(LOCAL, 'local', 'This computer', [{ id: 'parent', status: 'idle', workspaceSettledAt: SETTLED_AT }], () => SETTLED_AT)
    const forge = host(FORGE, 'remote', 'forge', [{ id: 'check', status: 'idle', delegatedBy: 'relay:desktop-a:parent', workspaceSettledAt: '2026-10-28T10:00:05.000Z' }], () => SETTLED_AT)
    try {
      // Only local host has joined so far; user restores parent before forge connects.
      router.add(local.connection)
      await router.command({ type: 'restore-thread', threadId: parentKey }, desktopWindowClient())
      expect([...settles.of(parentKey)?.settled ?? []]).toEqual([hostEntityKey(FORGE, 'check')])
      // Forge connects afterwards: reconciliation restores check and then forgets the record.
      router.add(forge.connection)
      await vi.waitFor(() => expect(forge.command).toHaveBeenCalledWith({ type: 'restore-thread', threadId: 'check' }, desktopWindowClient()))
      await vi.waitFor(() => expect(settles.of(parentKey)).toBeUndefined())
    } finally { router.dispose() }
  })
})
