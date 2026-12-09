// @vitest-environment node
import vm from 'node:vm'
import { expect, it } from 'vitest'
import { clientAgentState, delegatingKey, delegatingThreadOfLink, hostEntityKey, mapHostReferences, parseHostEntityKey, projectClientAgentState, type DelegatingKeys } from '../../../src/shared/clientIdentity'
import type { AgentState } from '../../../src/shared/agents'
import { noteThreadsReplaced } from '../../../src/shared/threadListPatches'
import { threadsStateFixture } from '../../fixtures/agentState'
import { syntheticModelCatalog } from '../../fixtures/modelCatalog'

const HOST = '33333333-3333-4333-8333-333333333333'

/** What `clientAgentState` did before #917: it walked the whole state, the catalog and threads included. */
function walkedEverything(state: AgentState): AgentState {
  const hostId = state.hostId ?? state.host.hostId!
  const mapped = mapHostReferences(state, id => hostEntityKey(hostId, id))
  return { ...mapped, hostId,
    host: { ...mapped.host,
      projects: mapped.host.projects.map(project => ({ ...project, id: hostEntityKey(project.hostId ?? hostId, project.id) })),
      threads: state.host.threads.map(thread => ({ ...thread, id: hostEntityKey(thread.hostId ?? hostId, thread.id), projectId: hostEntityKey(thread.hostId ?? hostId, thread.projectId) })) } }
}

it('keys a host state as walking all of it did, keeping its catalog and walking no thread (#917)', () => {
  const state = threadsStateFixture()
  state.hostId = HOST
  state.host.models = syntheticModelCatalog(12)
  const thread = state.host.threads[0]!
  state.threadDrafts = [{ threadId: thread.id, text: 'Draft', attachments: [], revision: 1 }] as unknown as AgentState['threadDrafts']
  state.busyThreadIds = [thread.id]
  state.draftThreadId = thread.id
  const projected = clientAgentState(state)
  expect(projected).toEqual(walkedEverything(state))
  expect(projected.host.models).toBe(state.host.models)
  expect(projected.activeThreadId).toBe(hostEntityKey(HOST, state.activeThreadId!))
  expect(projected.busyThreadIds).toEqual([hostEntityKey(HOST, thread.id)])
  expect(projected.host.threads[0]!.id).toBe(hostEntityKey(HOST, thread.id))
})

it('names the thread that delegated to a thread as the window names threads, so its link finds it (ADR-0081)', () => {
  const state = threadsStateFixture()
  state.hostId = HOST
  const [parent, child] = state.host.threads
  child!.delegatedBy = parent!.id
  const projected = clientAgentState(state)
  const keyed = projected.host.threads.find(thread => thread.id === hostEntityKey(HOST, child!.id))!
  expect(keyed.delegatedBy).toBe(hostEntityKey(HOST, parent!.id))
  expect(projected.host.threads.some(thread => thread.id === keyed.delegatedBy)).toBe(true)
  // A thread no other thread started gains no link.
  expect(projected.host.threads.find(thread => thread.id === hostEntityKey(HOST, parent!.id))).not.toHaveProperty('delegatedBy')
})

it('names a thread on another machine that delegated as the window names it, whichever machine started the child (#1316 part 3)', () => {
  const FORGE = '44444444-4444-4444-8444-444444444444', DESKTOP = '55555555-5555-4555-8555-555555555555', MAC = '66666666-6666-4666-8666-666666666666'
  const linkOf = (hostId: string, delegatedBy: string, across?: DelegatingKeys): string | undefined => {
    const state = threadsStateFixture()
    state.hostId = hostId
    state.host.threads[1]!.delegatedBy = delegatedBy
    return projectClientAgentState(state, undefined, across).output.host.threads[1]!.delegatedBy
  }
  const desktop = { desktopHostId: DESKTOP, clientId: 'client-1' }
  // A child the desktop relay started on This computer for a thread on forge names that thread by the window's key.
  expect(linkOf(DESKTOP, hostEntityKey(FORGE, 'parent'), desktop)).toBe(hostEntityKey(FORGE, 'parent'))
  // A child the desktop started on forge for one of its own threads names it through the caller's key there.
  expect(linkOf(FORGE, 'relay:client-1:parent', desktop)).toBe(hostEntityKey(DESKTOP, 'parent'))
  // A child on the Mac for a thread on forge, through the relay, names the forge thread.
  expect(linkOf(MAC, `relay:client-1:${hostEntityKey(FORGE, 'parent')}`, desktop)).toBe(hostEntityKey(FORGE, 'parent'))
  // Without the desktop's own ID, as on a phone, a desktop thread's caller key stays as its host names it.
  expect(linkOf(FORGE, 'relay:client-1:parent', { clientId: 'client-1' })).toBe(hostEntityKey(FORGE, 'relay:client-1:parent'))
  expect(delegatingKey(FORGE, 'parent', desktop)).toBe(hostEntityKey(FORGE, 'parent'))
})

it('keys a caller as this computer\'s thread only when the host names this computer as the desktop that asked (#1316 part 3)', () => {
  const FORGE = '44444444-4444-4444-8444-444444444444', DESKTOP = '55555555-5555-4555-8555-555555555555'
  // Two desktops paired with forge may each have a thread named "parent": only the one forge knows as client-1 is this one.
  expect(delegatingKey(FORGE, 'relay:client-1:parent', { desktopHostId: DESKTOP, clientId: 'client-1' })).toBe(hostEntityKey(DESKTOP, 'parent'))
  expect(delegatingKey(FORGE, 'relay:client-2:parent', { desktopHostId: DESKTOP, clientId: 'client-1' })).toBe(hostEntityKey(FORGE, 'relay:client-2:parent'))
  // A host this computer has no client ID for names none of its threads.
  expect(delegatingKey(FORGE, 'relay:client-1:parent', { desktopHostId: DESKTOP })).toBe(hostEntityKey(FORGE, 'relay:client-1:parent'))
})

it('names the thread a link names by its machine, and this computer\'s only for the client ID its host knows it by (#1217)', () => {
  const FORGE = '44444444-4444-4444-8444-444444444444', DESKTOP = '55555555-5555-4555-8555-555555555555', desktop = { desktopHostId: DESKTOP, clientId: 'client-1' }
  expect(delegatingThreadOfLink(FORGE, 'parent', desktop)).toEqual({ hostId: FORGE, id: 'parent' })
  expect(delegatingThreadOfLink(FORGE, hostEntityKey(DESKTOP, 'parent'), {})).toEqual({ hostId: DESKTOP, id: 'parent' })
  expect(delegatingThreadOfLink(FORGE, `relay:client-2:${hostEntityKey(DESKTOP, 'parent')}`, desktop)).toEqual({ hostId: DESKTOP, id: 'parent' })
  expect(delegatingThreadOfLink(FORGE, 'relay:client-1:parent', desktop)).toEqual({ hostId: DESKTOP, id: 'parent' })
  // Another desktop's thread of the same ID is not this computer's: the link names no machine here.
  expect(delegatingThreadOfLink(FORGE, 'relay:client-2:parent', desktop)).toEqual({ id: 'parent' })
  expect(delegatingThreadOfLink(FORGE, 'relay:client-1:parent', {})).toEqual({ id: 'parent' })
})

it('keys every delegation link by its own host in Stable, saved Owl links included, as before #1316', () => {
  const FORGE = '44444444-4444-4444-8444-444444444444', DESKTOP = '55555555-5555-4555-8555-555555555555'
  const linkOf = (hostId: string, delegatedBy: string, across?: DelegatingKeys): string | undefined => {
    const state = threadsStateFixture()
    state.hostId = hostId
    state.host.threads[1]!.delegatedBy = delegatedBy
    return projectClientAgentState(state, undefined, across).output.host.threads[1]!.delegatedBy
  }
  // Neither link finds a thread, so the child keeps its own row in the sidebar, as a child whose parent is gone does.
  expect(linkOf(DESKTOP, hostEntityKey(FORGE, 'parent'))).toBe(hostEntityKey(DESKTOP, hostEntityKey(FORGE, 'parent')))
  expect(linkOf(FORGE, 'relay:client-1:parent')).toBe(hostEntityKey(FORGE, 'relay:client-1:parent'))
  expect(linkOf(FORGE, 'parent')).toBe(hostEntityKey(FORGE, 'parent'))
  // A projection keyed otherwise is not reused for the next one.
  const state = threadsStateFixture()
  state.hostId = FORGE
  state.host.threads[1]!.delegatedBy = 'relay:client-1:parent'
  const owl = projectClientAgentState(state, undefined, { desktopHostId: DESKTOP, clientId: 'client-1' })
  expect(owl.output.host.threads[1]!.delegatedBy).toBe(hostEntityKey(DESKTOP, 'parent'))
  expect(projectClientAgentState(state, owl).output.host.threads[1]!.delegatedBy).toBe(hostEntityKey(FORGE, 'relay:client-1:parent'))
})

it('keeps cross-machine sub-agents attached to their desktop parent across desktop re-pair without claiming other desktops (#2863)', () => {
  const FORGE = '44444444-4444-4444-8444-444444444444', DESKTOP = '55555555-5555-4555-8555-555555555555'
  // New delegations carry the persistent desktop hostId inside the relay caller, surviving any clientId change.
  expect(delegatingKey(FORGE, `relay:old-client:${hostEntityKey(DESKTOP, 'parent')}`, { desktopHostId: DESKTOP, clientId: 'new-client' }))
    .toBe(hostEntityKey(DESKTOP, 'parent'))
  expect(delegatingThreadOfLink(FORGE, `relay:old-client:${hostEntityKey(DESKTOP, 'parent')}`, { desktopHostId: DESKTOP, clientId: 'new-client' }))
    .toEqual({ hostId: DESKTOP, id: 'parent' })

  // Pre-re-pair bare links resolve when the old clientId is remembered in previousClientIds.
  const rePaired: DelegatingKeys = { desktopHostId: DESKTOP, clientId: 'new-client', previousClientIds: ['old-client'] }
  expect(delegatingKey(FORGE, 'relay:old-client:parent', rePaired)).toBe(hostEntityKey(DESKTOP, 'parent'))
  expect(delegatingThreadOfLink(FORGE, 'relay:old-client:parent', rePaired)).toEqual({ hostId: DESKTOP, id: 'parent' })
  // Another desktop's unknown clientId still does NOT resolve to this desktop.
  expect(delegatingKey(FORGE, 'relay:other-desktop:parent', rePaired)).toBe(hostEntityKey(FORGE, 'relay:other-desktop:parent'))
  expect(delegatingThreadOfLink(FORGE, 'relay:other-desktop:parent', rePaired)).toEqual({ id: 'parent' })

  // Pre-fix re-paired links with an unrecorded old clientId recover ONLY for remote threads owned by this desktop's local delegation store.
  const state = threadsStateFixture()
  state.hostId = FORGE
  const child = state.host.threads[1]!
  child.delegatedBy = 'relay:forgotten-old-client:parent'
  const withoutOwnership = projectClientAgentState(state, undefined, { desktopHostId: DESKTOP, clientId: 'new-client', ownsThreadRevision: 0 })
  expect(withoutOwnership.output.host.threads[1]!.delegatedBy).toBe(hostEntityKey(FORGE, 'relay:forgotten-old-client:parent'))
  const withOwnership = projectClientAgentState(state, withoutOwnership, {
    desktopHostId: DESKTOP,
    clientId: 'new-client',
    ownsThread: (threadId, caller) => threadId === child.id && caller === 'parent',
    ownsThreadRevision: 1,
  })
  expect(withOwnership.output.host.threads[1]!.delegatedBy).toBe(hostEntityKey(DESKTOP, 'parent'))
  // Another remote thread with the same caller name but not in this desktop's local delegation store is NOT claimed.
  expect(delegatingKey(FORGE, 'relay:forgotten-old-client:parent', {
    desktopHostId: DESKTOP,
    clientId: 'new-client',
    ownsThread: (threadId, caller) => threadId === child.id && caller === 'parent',
  }, 'someone-elses-thread')).toBe(hostEntityKey(FORGE, 'relay:forgotten-old-client:parent'))
})

it('ignores a mismatched-length thread replacement edge instead of reusing a stale thread list', () => {
  const prev = threadsStateFixture()
  prev.hostId = HOST
  const first = projectClientAgentState(prev)

  const next = threadsStateFixture()
  next.hostId = HOST
  const kept = next.host.threads[0]!
  next.host.threads = [{ ...kept, title: 'Updated first thread' }]
  // Even if a caller erroneously records a replacement edge across different thread counts, projection rebuilds cleanly.
  noteThreadsReplaced(next.host, prev.host, [0])

  const second = projectClientAgentState(next, first)
  expect(second.output.host.threads.map(thread => [thread.id, thread.title])).toEqual([
    [hostEntityKey(HOST, kept.id), 'Updated first thread'],
  ])

  // Mutating the thread array in place on the same state object (and on a fresh host wrapper) must rebuild cleanly.
  next.host.threads.length = 0
  expect(projectClientAgentState(next, second).output.host.threads).toEqual([])
  expect(projectClientAgentState({ ...next, host: { ...next.host } }, second).output.host.threads).toEqual([])

  // Replacing `state.host.threads` with a different equal-length array on the same `state` object must also rebuild.
  next.host.threads = [{ ...kept, title: 'Replaced equal-length array' }]
  expect(projectClientAgentState(next, second).output.host.threads[0]?.title).toBe('Replaced equal-length array')
})

it('visits zero unchanged thread records when projecting a one-thread in-place replacement', () => {
  const firstState = threadsStateFixture()
  firstState.hostId = HOST
  const template = firstState.host.threads[0]!
  firstState.host.threads = Array.from({ length: 40 }, (_, index) => ({
    ...template,
    id: `thread-${index}`,
    title: `Thread ${index} v1`,
  }))
  const first = projectClientAgentState(firstState)

  let unchangedReads = 0
  const nextThreads = firstState.host.threads.map((record, index) => (
    index === 0
      ? { ...record, title: 'Thread 0 v2' }
      : new Proxy(record, {
        get(target, prop, receiver) {
          unchangedReads++
          return Reflect.get(target, prop, receiver)
        },
      })
  ))
  const nextState: AgentState = {
    ...firstState,
    host: { ...firstState.host, threads: nextThreads },
  }
  noteThreadsReplaced(nextState.host, firstState.host, [0])

  const second = projectClientAgentState(nextState, first)
  expect(unchangedReads).toBe(0)
  expect(second.output.host.threads[0]?.title).toBe('Thread 0 v2')
  expect(second.output.host.threads[1]).toBe(first.output.host.threads[1])
})

it('parses host entity keys identically to the UUID regex across mixed case, newlines, colons, and invalid inputs', () => {
  const referenceRegex = /^host:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}):([\s\S]+)$/iu
  const cases = [
    `host:${HOST}:thread-1`,
    `HOST:${HOST.toUpperCase()}:nested:${HOST}:id`,
    `Host:aBcDeF01-2345-6789-AbCd-Ef0123456789:line1\nline2 🚀`,
    `ho\u017ft:${HOST}:long-s`,
    `host:${HOST}:`,
    `host:${HOST}`,
    `host:gggggggg-3333-4333-8333-333333333333:id`,
    `host:33333333_3333-4333-8333-333333333333:id`,
    `host:33333333-3333-4333-8333-33333333333/:id`,
    `host:33333333-3333-4333-8333-33333333333\u0161:id`,
    `\u0168ost:${HOST}:id`,
    'thread-plain',
    '',
    HOST,
  ]
  for (const input of cases) {
    const match = referenceRegex.exec(input)
    const expected = match ? { hostId: match[1]!, id: match[2]! } : null
    expect(parseHostEntityKey(input), input).toEqual(expected)
  }
})

it('preserves copy-on-write identity, null prototypes, NaN, opaque subtrees, and non-plain values in mapHostReferences', () => {
  const created = new Date(1234)
  const bytes = new Uint8Array([1, 2, 3])
  const opaqueMessages = [{ threadId: 'untouched-inside-opaque' }]
  const original = {
    count: Number.NaN,
    created,
    bytes,
    ownerPersonal: { kind: 'personal', ownerId: 'p1' },
    ownerThread: { kind: 'thread', ownerId: 't1' },
    messages: opaqueMessages,
    threadIds: ['t1', 42],
  }

  // Identity mapper makes zero copies across the entire object graph.
  expect(mapHostReferences(original, id => id)).toBe(original)

  // Rewriting IDs copies only changed paths while keeping opaque/unchanged subtrees and non-plain objects by reference.
  const mapped = mapHostReferences(original, id => hostEntityKey(HOST, id))
  expect(mapped).not.toBe(original)
  expect(mapped.created).toBe(created)
  expect(mapped.bytes).toBe(bytes)
  expect(mapped.messages).toBe(opaqueMessages)
  expect(mapped.ownerPersonal).toBe(original.ownerPersonal)
  expect(mapped.ownerThread.ownerId).toBe(hostEntityKey(HOST, 't1'))
  expect(mapped.threadIds).toEqual([hostEntityKey(HOST, 't1'), 42])

  // Null-prototype objects stay null-prototype when copied and keep === identity when unchanged.
  const nullProto = Object.assign(Object.create(null) as { threadId: string; other: number }, { threadId: 't1', other: 1 })
  expect(mapHostReferences(nullProto, id => id)).toBe(nullProto)
  const copiedNullProto = mapHostReferences(nullProto, id => hostEntityKey(HOST, id))
  expect(Object.getPrototypeOf(copiedNullProto)).toBeNull()
  expect(copiedNullProto.threadId).toBe(hostEntityKey(HOST, 't1'))

  // Class instances and cross-realm objects with [object Object] tag are still walked; custom Symbol.toStringTag is skipped.
  class Box {
    threadId = 't1'
  }
  const box = new Box()
  expect(mapHostReferences(box, id => id)).toBe(box)
  expect(mapHostReferences(box, id => hostEntityKey(HOST, id))).toEqual({ threadId: hostEntityKey(HOST, 't1') })

  const crossRealm = vm.runInNewContext('({ threadId: "t1", nested: { count: 1 } })') as { threadId: string; nested: { count: number } }
  const mappedCrossRealm = mapHostReferences(crossRealm, id => hostEntityKey(HOST, id))
  expect(mappedCrossRealm.threadId).toBe(hostEntityKey(HOST, 't1'))
  expect(mappedCrossRealm.nested).toBe(crossRealm.nested)

  const tagged = { [Symbol.toStringTag]: 'Custom', threadId: 't1' }
  expect(mapHostReferences(tagged, id => hostEntityKey(HOST, id))).toBe(tagged)

  // Sparse arrays preserve holes when copied and stay === when unchanged.
  const sparse: unknown[] = new Array(3)
  sparse[2] = { threadId: 't1' }
  expect(mapHostReferences(sparse, id => id)).toBe(sparse)
  const mappedSparse = mapHostReferences(sparse, id => hostEntityKey(HOST, id))
  expect(0 in mappedSparse).toBe(false)
  expect(1 in mappedSparse).toBe(false)
  expect(mappedSparse[2]).toEqual({ threadId: hostEntityKey(HOST, 't1') })
})

it('reuses projected fields when plain object keys match in a different order or contain signed zero', () => {
  const firstState = threadsStateFixture()
  firstState.hostId = HOST
  firstState.threadDrafts = [
    { threadId: 'thread-1', text: 'Draft', attachments: [], revision: 0 },
  ] as unknown as AgentState['threadDrafts']
  const first = projectClientAgentState(firstState)

  const reorderedState: AgentState = {
    ...firstState,
    threadDrafts: [
      { revision: -0, attachments: [], text: 'Draft', threadId: 'thread-1' },
    ] as unknown as AgentState['threadDrafts'],
  }
  const second = projectClientAgentState(reorderedState, first)
  expect(second.output.threadDrafts).toBe(first.output.threadDrafts)
})
