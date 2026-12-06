// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { open } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { archivableWatcherRequests, NOTHING_ARCHIVED, removeArchivedWork, WATCHER_ARCHIVE_FILE, WATCHER_ARCHIVE_INDEX, WATCHER_LIVE_CLOSED_REQUESTS,
  WatcherArchive, watcherArchiveBatch, watcherArchiveChoice, WatcherArchiveUnreadable, type WatcherArchiveOpen } from '../../../src/main/agents/watcherArchive'
import { emptyWatcherRecord, watcherRecordSchema, type WatcherOperation, type WatcherRecord, type WatcherRequest } from '../../../src/shared/watcher'
import { watcherTakeovers } from '../../../src/shared/watcherRoom'

// Watcher's archive (#1759): what may leave the live record, that the record stays valid without it, and that the store
// gives back the work placed on the messages a conversation holds, follows Keep local history and survives a restart.
/** While `most` is set, every file write takes at most that many bytes, as a short write on a full disk does. */
const shortWrites = vi.hoisted(() => ({ most: undefined as number | undefined }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, open: async (...args: Parameters<typeof actual.open>) => {
    const file = await actual.open(...args)
    const most = shortWrites.most
    if (most === undefined) return file
    const write = file.write.bind(file) as (buffer: Uint8Array, offset: number, length: number) => Promise<{ bytesWritten: number }>
    return Object.assign(file, { write: (buffer: Uint8Array, offset = 0, length = buffer.byteLength - offset) => write(buffer, offset, Math.min(length, most)) })
  } }
})
const roots: string[] = []
afterEach(async () => { shortWrites.most = undefined; for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

const HOST = '00000000-0000-4000-8000-000000000001'
const WATCHER = { hostId: HOST, threadId: 'watcher-thread' }
const at = (minute: number): string => new Date(Date.UTC(2026, 9, 20, 0, minute)).toISOString()
const digest = (index: number): string => index.toString(16).padStart(64, '0')

/** `count` closed requests, each rooted in message `m{index}` and begun in its own prompt turn with one send. */
function record(count: number, extra: (record: WatcherRecord) => void = () => {}): WatcherRecord {
  const value = emptyWatcherRecord()
  value.current = { target: WATCHER, projectId: 'project', provider: 'claude', creationOperationId: randomUUID(), createdAt: at(0) }
  value.promptTurns = []
  for (let index = 0; index < count; index++) {
    const id = randomUUID(), turn = randomUUID(), target = { hostId: HOST, threadId: `worker-${index % 7}` }
    value.requests.push({ id, watcher: WATCHER, rootUserMessageId: `m${index}`, state: 'closed', createdAt: at(index), closedAt: at(index),
      participants: [{ target, requestId: id, startedBy: 'watcher', generation: 0, state: 'participating', promptCount: 1 }] })
    value.promptTurns.push({ id: turn, watcher: WATCHER, createdAt: at(index), rootUserMessageId: `m${index}` })
    value.operations.push({ id: randomUUID(), requestId: id, retryKey: randomUUID(), digest: digest(index + 1), promptTurnId: turn, action: 'send', target,
      generation: 0, deliveryState: 'accepted', createdAt: at(index), updatedAt: at(index), receiptId: `receipt-${index}`, cardId: `card-${index}`, outcome: 'answered', outcomeAt: at(index) })
  }
  extra(value)
  return watcherRecordSchema.parse(value)
}
const requestAt = (value: WatcherRecord, index: number): WatcherRequest => value.requests[index]!
const operationOf = (value: WatcherRecord, request: WatcherRequest): WatcherOperation => value.operations.find(item => item.requestId === request.id)!
/** The requests archiving leaves in the record without their work, since they hold a thread. */
const heldOf = (from: WatcherRecord, retains?: (operation: Readonly<WatcherOperation>) => boolean): ReadonlySet<string> => watcherArchiveChoice(from, retains).held
/** `from` as archiving leaves it: what `archivableWatcherRequests` offers goes, and a request that holds a thread stays without its work. */
const archived = (from: WatcherRecord): WatcherRecord => {
  const next = structuredClone(from) as WatcherRecord
  const { archivable, held } = watcherArchiveChoice(from)
  removeArchivedWork(next, new Set(archivable), held)
  return next
}
/** The threads whose queue a stopped participation holds, as `preserveUserQueue` asks it of each. */
const heldQueues = (from: WatcherRecord): Set<string> => new Set(from.requests.flatMap(request => request.participants.flatMap(participant =>
  participant.state === 'participating' && (participant.automationStopped === true || request.state === 'stopped' && participant.startedBy === 'watcher') ? [participant.target.threadId] : [])))

describe('what leaves the live record', () => {
  it('keeps the newest closed requests and lets the older go, oldest first', () => {
    const value = record(WATCHER_LIVE_CLOSED_REQUESTS + 60)
    const ids = archivableWatcherRequests(value)
    expect(ids).toEqual(value.requests.slice(0, 60).map(item => item.id))
    expect(archivableWatcherRequests(record(WATCHER_LIVE_CLOSED_REQUESTS))).toEqual([])
  })

  it('keeps every request something still names, and an active one, whatever its age', () => {
    const value = record(WATCHER_LIVE_CLOSED_REQUESTS + 20, next => {
      next.requests[0]!.state = 'active'; next.requests[0]!.closedAt = null
      next.reservations.push({ target: next.requests[1]!.participants[0]!.target, requestId: next.requests[1]!.id, operationId: next.operations[1]!.id, generation: 0, reason: 'creation' })
      next.localTakeovers = [{ target: { hostId: HOST, threadId: 'taken' }, at: at(2), lastRequestId: next.requests[2]!.id }]
      next.operations[3]!.deliveryState = 'uncertain'
      next.operations[4]!.creationUncertain = true
      // A request a paired desktop made here goes like any other (#1759): its reads are answered from the archive.
      next.requests[5]!.remoteOrigin = { clientId: 'desktop', master: next.current!, creationOperationId: randomUUID(), ceiling: 'approval-required' }
      next.requests[6]!.userFollowups = [{ draftId: randomUUID() }]
      // Two requests took the same thread over: the newer of them holds the fence, the older may go.
      for (const index of [7, 8]) Object.assign(next.requests[index]!.participants[0]!, { target: { hostId: HOST, threadId: 'fenced' }, state: 'taken-over', takeover: { reason: 'user-send', at: at(index) } })
      next.operations[7]!.target = next.operations[8]!.target = { hostId: HOST, threadId: 'fenced' }
      next.remoteAbsences = [{ operationId: next.operations[9]!.id, master: next.current!, clientId: 'desktop', observedAt: at(9) }]
      // A stopped request whose worker Watcher started still holds that thread's queue for the user's review, as does a
      // participation whose automation was stopped (preserveUserQueue).
      next.requests[12]!.state = 'stopped'
      next.requests[13]!.participants[0]!.automationStopped = true
    })
    const retains = (operation: Readonly<WatcherOperation>): boolean => operation.id === value.operations[10]!.id
    const leaving = new Set(archivableWatcherRequests(value, retains)), held = heldOf(value, retains)
    for (const index of [0, 1, 3, 4, 6, 9, 10]) expect.soft(leaving.has(requestAt(value, index).id), `request ${index}`).toBe(false)
    for (const index of [2, 5, 7, 8, 11, 12, 13, 19]) expect.soft(leaving.has(requestAt(value, index).id), `request ${index}`).toBe(true)
    // A takeover's boundary, the newest takeover of a thread and each thread's stop stay as requests, without their work (#1759).
    expect(held).toEqual(new Set([2, 8, 12, 13].map(index => requestAt(value, index).id)))
  })

  it('keeps the newest request that records each thread\'s stop without its work, and lets the older ones of that thread go', () => {
    const origin = (next: WatcherRecord): NonNullable<WatcherRequest['remoteOrigin']> => ({ clientId: 'desktop', master: next.current!, creationOperationId: randomUUID(), ceiling: 'approval-required' })
    const value = record(WATCHER_LIVE_CLOSED_REQUESTS + 30, next => {
      // Stop watching and Watcher's Stop mark every request the thread took part in: worker-1 in requests 1 and 8.
      for (const index of [1, 8]) next.requests[index]!.participants[0]!.automationStopped = true
      // A stopped request on a thread Watcher started is a stop too: worker-3 in request 3, then a marked one in 10.
      next.requests[3]!.state = 'stopped'
      next.requests[10]!.participants[0]!.automationStopped = true
      // A paired desktop's request with a stop stays whatever its age, since it can come back: worker-2 in 2, then 9.
      next.requests[2]!.participants[0]!.automationStopped = true
      next.requests[2]!.remoteOrigin = origin(next)
      next.requests[9]!.participants[0]!.automationStopped = true
      // A stop that was taken over or let go holds nothing: worker-4 in request 4.
      Object.assign(next.requests[4]!.participants[0]!, { automationStopped: true, state: 'relinquished' })
    })
    const leaving = new Set(archivableWatcherRequests(value))
    for (const index of [1, 3, 4, 8, 9, 10]) expect.soft(leaving.has(requestAt(value, index).id), `request ${index}`).toBe(true)
    expect(leaving.has(requestAt(value, 2).id)).toBe(false)
    expect(heldOf(value)).toEqual(new Set([8, 9, 10].map(index => requestAt(value, index).id)))
    // Each thread's newest stop stays where it was, without its work; a paired desktop's stays with it.
    const next = archived(value)
    for (const index of [2, 8, 9, 10]) expect.soft(next.requests.find(item => item.id === requestAt(value, index).id), `request ${index}`).toEqual(requestAt(value, index))
    expect(next.operations.filter(operation => [8, 9, 10].some(index => operation.requestId === requestAt(value, index).id))).toEqual([])
    expect(next.operations.some(operation => operation.requestId === requestAt(value, 2).id)).toBe(true)
    expect(heldQueues(next)).toEqual(heldQueues(value))
  })

  it('counts a thread\'s stop on a closed request, so a settle under a newer one does not end the hold', () => {
    const value = record(WATCHER_LIVE_CLOSED_REQUESTS + 30, next => {
      // worker-1: closed long ago in 1 and 8, and stopped again under request 15, which is still active.
      for (const index of [1, 8, 15]) next.requests[index]!.participants[0]!.automationStopped = true
      Object.assign(next.requests[15]!, { state: 'active', closedAt: null })
      // worker-2: closed in 2 and 9, and stopped under 16, closed, whose settle has not come back yet.
      for (const index of [2, 9, 16]) next.requests[index]!.participants[0]!.automationStopped = true
      next.operations[16]!.deliveryState = 'dispatching'
      // worker-3: closed in 3 and 10, and stopped under 17, a paired desktop's, which that desktop can settle.
      for (const index of [3, 10, 17]) next.requests[index]!.participants[0]!.automationStopped = true
      next.requests[17]!.remoteOrigin = { clientId: 'desktop', master: next.current!, creationOperationId: randomUUID(), ceiling: 'approval-required' }
    })
    const leaving = new Set(archivableWatcherRequests(value))
    for (const index of [1, 2, 3, 8, 9, 10]) expect.soft(leaving.has(requestAt(value, index).id), `request ${index}`).toBe(true)
    for (const index of [15, 16, 17]) expect.soft(leaving.has(requestAt(value, index).id), `request ${index}`).toBe(false)
    expect(heldOf(value)).toEqual(new Set([8, 9, 10].map(index => requestAt(value, index).id)))
    // Each newer request lets go of its own participation alone, as an accepted settle under it does: the hold stays.
    const next = archived(value)
    for (const index of [15, 16, 17]) next.requests.find(item => item.id === requestAt(value, index).id)!.participants[0]!.state = 'relinquished'
    expect(heldQueues(next)).toEqual(new Set(['worker-1', 'worker-2', 'worker-3']))
  })

  it('keeps the request a stopped thread\'s takeover line is drawn from, so the user\'s next send there still shows it', () => {
    const OLDER = { hostId: HOST, threadId: 'older-watcher-thread' }
    const value = record(WATCHER_LIVE_CLOSED_REQUESTS + 30, next => {
      // worker-1 was stopped: requests 1 and 8 are ordinary requests of this Watcher, 15 is its standing watch's, the newest.
      for (const index of [1, 8, 15]) next.requests[index]!.participants[0]!.automationStopped = true
      next.requests[15]!.standingWatchId = randomUUID()
      // worker-2 was stopped too: request 2 is an older Watcher conversation's, 9 this one's, 16 a standing watch's.
      for (const index of [2, 9, 16]) next.requests[index]!.participants[0]!.automationStopped = true
      next.requests[2]!.watcher = OLDER
      next.requests[16]!.standingWatchId = randomUUID()
    })
    // The standing watch's request holds the queue; the newest ordinary one of each conversation holds the line.
    expect(heldOf(value)).toEqual(new Set([2, 8, 9, 15, 16].map(index => requestAt(value, index).id)))
    // The user sends in each stopped thread: every stopped participation the record holds becomes a takeover (`takeoverChange`).
    const sent = (from: WatcherRecord): WatcherRecord => {
      const next = structuredClone(from) as WatcherRecord
      for (const request of next.requests) for (const participant of request.participants) {
        if (participant.state === 'participating' && participant.automationStopped) Object.assign(participant, { state: 'taken-over', takeover: { reason: 'user-send', at: at(500) } })
      }
      return next
    }
    const left = archived(value)
    expect(left.requests.some(item => item.id === requestAt(value, 1).id)).toBe(false)
    for (const current of [value.current!, { ...value.current!, target: OLDER }]) {
      const lines = watcherTakeovers({ current, requests: sent(value).requests })
      expect(lines.length).toBeGreaterThan(0)
      expect(watcherTakeovers({ current, requests: sent(left).requests })).toEqual(lines)
    }
  })

  it('holds each stopped thread\'s queue as before, with a record no longer than its newest requests and one per stopped thread, without its work', () => {
    // A record as weeks of Stop watching leave it: 3,000 closed requests over 300 threads, every participation stopped.
    const threads = 300, count = 3_000
    const value = record(count, next => {
      next.requests.forEach((request, index) => {
        const target = { hostId: HOST, threadId: `stopped-${index % threads}` }
        Object.assign(request.participants[0]!, { target, automationStopped: true })
        next.operations[index]!.target = target
      })
    })
    const ids = archivableWatcherRequests(value)
    // Every older request's work goes. The newest 200 name the last 200 of the 300 threads; the other 100 threads each keep
    // their newest request, without its work.
    expect(ids).toHaveLength(count - WATCHER_LIVE_CLOSED_REQUESTS)
    expect(heldOf(value).size).toBe(threads)
    const next = archived(value)
    expect(next.requests).toHaveLength(threads)
    expect(next.operations).toHaveLength(WATCHER_LIVE_CLOSED_REQUESTS)
    expect(heldQueues(next)).toEqual(heldQueues(value))
    expect(heldQueues(next).size).toBe(threads)
    expect(() => watcherRecordSchema.parse(next)).not.toThrow()
    // Nothing more is due once it has gone: the record does not shrink and grow by turns.
    expect(archivableWatcherRequests(next)).toEqual([])
  })

  it('leaves a record that is still valid, with every reference it holds still named', () => {
    const value = record(WATCHER_LIVE_CLOSED_REQUESTS + 80, next => {
      next.reservations.push({ target: next.requests[1]!.participants[0]!.target, requestId: next.requests[1]!.id, operationId: next.operations[1]!.id, generation: 0, reason: 'creation' })
      next.localTakeovers = [{ target: { hostId: HOST, threadId: 'taken' }, at: at(2), lastRequestId: next.requests[2]!.id }]
    })
    const ids = archivableWatcherRequests(value)
    const batch = watcherArchiveBatch(value, ids)
    expect(batch.requests).toHaveLength(ids.length)
    expect(batch.operations.every(operation => ids.includes(operation.requestId))).toBe(true)
    expect(new Set(batch.promptTurns.map(turn => turn.id))).toEqual(new Set(batch.operations.map(operation => operation.promptTurnId)))
    const next = structuredClone(value) as WatcherRecord
    removeArchivedWork(next, new Set(ids), heldOf(value))
    expect(() => watcherRecordSchema.parse(next)).not.toThrow()
    expect(next.requests.filter(item => item.state !== 'active')).toHaveLength(WATCHER_LIVE_CLOSED_REQUESTS + 2)
    expect(next.requests.some(item => item.id === value.requests[1]!.id) && next.requests.some(item => item.id === value.requests[2]!.id)).toBe(true)
    expect(next.operations).toHaveLength(value.operations.length - ids.length)
  })

  it('keeps, on each participation that stays and never saw its thread\'s head, Watcher\'s newest message there as the head it saw', () => {
    const value = record(WATCHER_LIVE_CLOSED_REQUESTS + 30, next => {
      next.requests[1]!.participants[0]!.automationStopped = true
      next.operations[1]!.messageId = 'watcher-sent'
    })
    expect(requestAt(value, 1).participants[0]!.lastUserMessageId).toBeUndefined()
    const next = archived(value)
    expect(next.requests[0]!.participants[0]!.lastUserMessageId).toBe('watcher-sent')
    expect(next.operations.some(operation => operation.messageId === 'watcher-sent')).toBe(false)
    // So does every other participation in that thread the record keeps, and none in a thread whose newest message stays.
    const newer = next.requests.filter(request => request.participants[0]!.target.threadId === 'worker-1').at(-1)!
    expect(newer.participants[0]!.lastUserMessageId).toBe('watcher-sent')
    expect(next.requests.filter(request => request.participants[0]!.target.threadId === 'worker-2').every(request => request.participants[0]!.lastUserMessageId === undefined)).toBe(true)
  })

  it('lets a request that held a thread go once a newer one holds it, and offers none that holds one again', () => {
    const value = record(WATCHER_LIVE_CLOSED_REQUESTS + 30, next => { next.requests[1]!.participants[0]!.automationStopped = true })
    const stop = requestAt(value, 1)
    const next = archived(value)
    expect(next.requests[0]!.id).toBe(stop.id)
    expect(archivableWatcherRequests(next)).toEqual([])
    // The user takes worker-1 over in a newer request: that takeover holds the thread now, and the old stop holds nothing.
    const newer = next.requests.findLast(request => request.participants[0]!.target.threadId === 'worker-1')!
    Object.assign(newer.participants[0]!, { state: 'taken-over', takeover: { reason: 'user-send', at: at(400) } })
    Object.assign(next.requests[0]!.participants[0]!, { state: 'taken-over', takeover: { reason: 'user-send', at: at(400) } })
    expect(archivableWatcherRequests(next)).toEqual([stop.id])
    expect(heldOf(next).has(stop.id)).toBe(false)
  })
})

describe('the archive on disk', () => {
  const directory = async () => { const root = await mkdtemp(join(tmpdir(), 'sotto-watcher-archive-')); roots.push(root); return root }

  it('gives back the work placed on the messages a conversation holds, and only that, after a restart too', async () => {
    const root = await directory(), value = record(300)
    const ids = archivableWatcherRequests(value)
    const archive = new WatcherArchive(root, () => true)
    await archive.append(watcherArchiveBatch(value, ids.slice(0, 50)))
    await archive.append(watcherArchiveBatch(value, ids.slice(50)))
    expect(archive.through()).toBe(at(99))
    // The conversation holds messages 90 to 299: the archived work rooted in 90 to 99 comes back, nothing older.
    const held = { threadId: WATCHER.threadId, ids: new Set(Array.from({ length: 210 }, (_, index) => `m${index + 90}`)), from: at(90) }
    for (const reader of [archive, new WatcherArchive(root, () => true)]) {
      const work = await reader.recall(held)
      expect(work.requests.map(item => item.rootUserMessageId)).toEqual(Array.from({ length: 10 }, (_, index) => `m${index + 90}`))
      expect(work.operations).toEqual(work.requests.map(request => operationOf(value, request)))
      expect(work.promptTurns.map(turn => turn.rootUserMessageId)).toEqual(work.requests.map(request => request.rootUserMessageId))
    }
    expect(await archive.recall({ threadId: 'another-watcher', ids: held.ids, from: at(90) })).toBe(NOTHING_ARCHIVED)
    expect(await archive.recall({ threadId: WATCHER.threadId, ids: new Set(['m250']), from: at(250) })).toBe(NOTHING_ARCHIVED)
  })

  it('brings back a takeover after the oldest held message, for its line', async () => {
    const root = await directory()
    const value = record(260, next => Object.assign(next.requests[30]!.participants[0]!, { state: 'taken-over', takeover: { reason: 'user-send', at: at(31) } }))
    // A later request records the same thread taken over, so this one may go.
    const later = record(1, next => Object.assign(next.requests[0]!.participants[0]!, { target: value.requests[30]!.participants[0]!.target, state: 'taken-over', takeover: { reason: 'user-send', at: at(250) } }))
    value.requests.push(later.requests[0]!)
    const archive = new WatcherArchive(root, () => true)
    await archive.append(watcherArchiveBatch(value, archivableWatcherRequests(value)))
    const work = await archive.recall({ threadId: WATCHER.threadId, ids: new Set(['m31']), from: at(31) })
    // Request 31 is rooted in the held message; request 30 comes for its takeover after it.
    expect(work.requests.map(item => item.id)).toEqual([value.requests[30]!.id, value.requests[31]!.id])
  })

  it('shows a request archived again as the newest batch holds it, so a takeover cleared since does not come back', async () => {
    const root = await directory()
    const value = record(260, next => Object.assign(next.requests[30]!.participants[0]!, { state: 'taken-over', takeover: { reason: 'user-send', at: at(31) } }))
    const archive = new WatcherArchive(root, () => true)
    await archive.append(watcherArchiveBatch(value, [value.requests[30]!.id]))
    // A watch takes the thread back, and the request, holding nothing now, is archived again without the takeover.
    const cleared = structuredClone(value) as WatcherRecord
    Object.assign(cleared.requests[30]!.participants[0]!, { state: 'participating' })
    delete cleared.requests[30]!.participants[0]!.takeover
    await archive.append(watcherArchiveBatch(cleared, [cleared.requests[30]!.id]))
    const work = await archive.recall({ threadId: WATCHER.threadId, ids: new Set(['m40']), from: at(31) })
    expect(work.requests.map(item => item.id)).not.toContain(value.requests[30]!.id)
  })

  it('keeps nothing on disk while Keep local history is off, removes the file when it goes off, and writes this run\'s when it comes back', async () => {
    const root = await directory(), value = record(260)
    let history = true
    const archive = new WatcherArchive(root, () => history)
    const batch = watcherArchiveBatch(value, archivableWatcherRequests(value))
    await archive.append(batch)
    expect((await readdir(root)).sort()).toEqual([WATCHER_ARCHIVE_INDEX, WATCHER_ARCHIVE_FILE].sort())
    history = false
    await archive.privacyChanged()
    expect(await readdir(root)).toEqual([])
    // What this run archived stays, in memory, as this run's conversation does.
    expect(archive.holds(batch.requests[0]!.id)).toBe(true)
    await archive.append(batch)
    expect(await readdir(root)).toEqual([])
    const held = { threadId: WATCHER.threadId, ids: new Set(['m0']), from: at(0) }
    expect((await archive.recall(held)).requests).toHaveLength(1)
    history = true
    await archive.privacyChanged()
    expect((await readdir(root)).sort()).toEqual([WATCHER_ARCHIVE_INDEX, WATCHER_ARCHIVE_FILE].sort())
    expect((await new WatcherArchive(root, () => true).recall(held)).requests).toHaveLength(1)
    // A start with history off removes what an earlier run saved.
    await new WatcherArchive(root, () => false).settled()
    expect(await readdir(root)).toEqual([])
  })

  it('keeps a paired desktop\'s work saved with Keep local history off, and nothing of this computer\'s own', async () => {
    const root = await directory()
    const value = record(260, next => { for (const index of [0, 1]) next.requests[index]!.remoteOrigin = { clientId: 'desktop', master: next.current!, creationOperationId: randomUUID(), ceiling: 'approval-required' } })
    const ids = archivableWatcherRequests(value), desktop = [requestAt(value, 0).id, requestAt(value, 1).id], own = ids.filter(id => !desktop.includes(id))
    const saved = async () => (await readFile(join(root, WATCHER_ARCHIVE_FILE), 'utf8').catch(() => '')).split('\n').filter(Boolean)
      .flatMap(line => (JSON.parse(line) as { requests: { id: string }[] }).requests.map(request => request.id))
    const reads = async (archive: WatcherArchive) => (await archive.read({ requests: desktop })).requests.map(item => item.id).sort()
    let history = true
    const archive = new WatcherArchive(root, () => history)
    await archive.append(watcherArchiveBatch(value, own))
    await archive.append(watcherArchiveBatch(value, desktop))
    history = false
    await archive.privacyChanged()
    expect((await saved()).sort()).toEqual([...desktop].sort())
    expect(await reads(archive)).toEqual([...desktop].sort())
    // This run's own work stays in memory, as this run's conversation does.
    expect(archive.holds(own[0]!)).toBe(true)
    // After a restart with history off, a desktop's work is still there, and its batch archived then is saved too.
    const later = record(270, next => { next.requests[2]!.remoteOrigin = { clientId: 'desktop', master: next.current!, creationOperationId: randomUUID(), ceiling: 'approval-required' } })
    const restarted = new WatcherArchive(root, () => false)
    expect(await reads(restarted)).toEqual([...desktop].sort())
    expect(restarted.hasRequest(own[0]!)).toBe(false)
    await restarted.append(watcherArchiveBatch(later, [requestAt(later, 2).id]))
    expect(await saved()).toContain(requestAt(later, 2).id)
    // An archive an earlier build saved with a desktop's requests among this computer's own keeps only those, read by its
    // lines, even with an index that cannot be read.
    await new WatcherArchive(root, () => false).settled()
    const mixed = await directory()
    await new WatcherArchive(mixed, () => true).append(watcherArchiveBatch(value, ids))
    await writeFile(join(mixed, WATCHER_ARCHIVE_INDEX), '{ not json')
    const recovered = new WatcherArchive(mixed, () => false)
    expect((await recovered.read({ requests: desktop })).requests.map(item => item.id).sort()).toEqual([...desktop].sort())
    expect(recovered.hasRequest(own[0]!)).toBe(false)
    expect((await readFile(join(mixed, WATCHER_ARCHIVE_FILE), 'utf8')).split('\n').filter(Boolean)).toHaveLength(1)
    // The unreadable index's copy, which named this computer's own work, goes too.
    expect((await readdir(mixed)).filter(name => name.includes('.corrupt-'))).toEqual([])
    // Without a desktop's work, a start with history off removes the file at once, as before.
    const plain = await directory()
    await new WatcherArchive(plain, () => true).append(watcherArchiveBatch(record(260), archivableWatcherRequests(record(260))))
    await new WatcherArchive(plain, () => false).settled()
    expect(await readdir(plain)).toEqual([])
  })

  it('keeps answering for a desktop\'s work while history going off rewrites the file, and leaves a file it cannot wholly read', async () => {
    const value = record(260, next => { for (const index of [0, 1]) next.requests[index]!.remoteOrigin = { clientId: 'desktop', master: next.current!, creationOperationId: randomUUID(), ceiling: 'approval-required' } })
    const ids = archivableWatcherRequests(value), desktop = [requestAt(value, 0).id, requestAt(value, 1).id], own = ids.filter(id => !desktop.includes(id))
    // Held part-way through writing the new file, the archive still knows the desktop's requests.
    const root = await directory()
    let history = true, release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let writing!: () => void
    const started = new Promise<void>(resolve => { writing = resolve })
    const archive = new WatcherArchive(root, () => history, async (path, flags) => {
      const file = await open(path, flags)
      if (flags === 'w') { writing(); await gate }
      return { read: (buffer, offset, length, position) => file.read(buffer, offset, length, position), sync: () => file.sync(), close: () => file.close(),
        write: (buffer, offset, length) => file.write(buffer, offset, length) }
    })
    await archive.append(watcherArchiveBatch(value, own))
    await archive.append(watcherArchiveBatch(value, desktop))
    history = false
    const going = archive.privacyChanged()
    await started
    expect(desktop.every(id => archive.hasRequest(id))).toBe(true)
    release(); await going
    expect(desktop.every(id => archive.hasRequest(id))).toBe(true)
    // A line that cannot be read may hold a desktop's identities, so the file is left as it is rather than lose them.
    const broken = await directory()
    await new WatcherArchive(broken, () => true).append(watcherArchiveBatch(value, own))
    await new WatcherArchive(broken, () => true).append(watcherArchiveBatch(value, desktop))
    const text = await readFile(join(broken, WATCHER_ARCHIVE_FILE), 'utf8'), first = text.indexOf('\n')
    await writeFile(join(broken, WATCHER_ARCHIVE_FILE), `${'x'.repeat(first)}${text.slice(first)}`)
    const kept = new WatcherArchive(broken, () => false)
    expect((await kept.read({ requests: desktop })).requests.map(item => item.id).sort()).toEqual([...desktop].sort())
    expect((await readFile(join(broken, WATCHER_ARCHIVE_FILE), 'utf8')).length).toBe(text.length)
    // A batch of this computer's own work the index never took, as after a failed index write, is not kept by history off.
    const stale = await directory()
    await new WatcherArchive(stale, () => true).append(watcherArchiveBatch(value, desktop))
    const line = `${JSON.stringify({ version: 1, from: at(0), through: at(300), ...watcherArchiveBatch(value, own) })}\n`
    await writeFile(join(stale, WATCHER_ARCHIVE_FILE), `${await readFile(join(stale, WATCHER_ARCHIVE_FILE), 'utf8')}${line}`)
    await new WatcherArchive(stale, () => false).settled()
    const left = (await readFile(join(stale, WATCHER_ARCHIVE_FILE), 'utf8')).split('\n').filter(Boolean).flatMap(item => (JSON.parse(item) as { requests: { id: string }[] }).requests.map(request => request.id))
    expect(left.sort()).toEqual([...desktop].sort())
  })

  /** `open` whose append fails, as a locked disk does. */
  const opening = (behaviour: { appendFails?: boolean }): WatcherArchiveOpen => async (path, flags) => {
    if (behaviour.appendFails && flags === 'a') throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    const file = await open(path, flags)
    return { read: (buffer, offset, length, position) => file.read(buffer, offset, length, position), sync: () => file.sync(), close: () => file.close(),
      write: (buffer, offset, length) => file.write(buffer, offset, length) }
  }

  it('writes every byte of a batch however short each write is, and reads it whole', async () => {
    const root = await directory(), value = record(260)
    const ids = archivableWatcherRequests(value)
    const archive = new WatcherArchive(root, () => true)
    shortWrites.most = 121
    await archive.append(watcherArchiveBatch(value, ids))
    shortWrites.most = undefined
    const fresh = new WatcherArchive(root, () => true)
    expect((await fresh.read({ requests: ids })).requests.map(item => item.id)).toEqual(ids)
  })

  it('refuses a lookup by ID when the batch the index names cannot be read, rather than calling the work absent', async () => {
    const root = await directory(), value = record(260)
    const ids = archivableWatcherRequests(value)
    await new WatcherArchive(root, () => true).append(watcherArchiveBatch(value, ids))
    const handle = await open(join(root, WATCHER_ARCHIVE_FILE), 'r+')
    await handle.truncate(100); await handle.close()
    const archive = new WatcherArchive(root, () => true)
    await archive.ready()
    expect(archive.hasRequest(ids[0]!)).toBe(true)
    await expect(archive.read({ requests: [ids[0]!] })).rejects.toBeInstanceOf(WatcherArchiveUnreadable)
  })

  it('keeps work held in memory until turning history back on has written it, when the write fails', async () => {
    const root = await directory(), value = record(260)
    let history = false
    const archive = new WatcherArchive(root, () => history, opening({ appendFails: true }))
    const batch = watcherArchiveBatch(value, archivableWatcherRequests(value))
    await archive.append(batch)
    history = true
    await expect(archive.privacyChanged()).rejects.toThrow()
    expect(archive.holds(batch.requests[0]!.id)).toBe(true)
    expect((await archive.read({ requests: [batch.requests[0]!.id] })).requests.map(item => item.id)).toContain(batch.requests[0]!.id)
  })

  it('adds one batch to what it holds for each batch archived, however many it already holds', async () => {
    /** The batches indexed in memory while one more is archived, after `held` one-request batches. */
    const added = async (held: number): Promise<number> => {
      const root = await directory(), value = record(WATCHER_LIVE_CLOSED_REQUESTS + held + 1)
      const ids = archivableWatcherRequests(value)
      const archive = new WatcherArchive(root, () => true)
      for (const id of ids.slice(0, held)) await archive.append(watcherArchiveBatch(value, [id]))
      const prototype = WatcherArchive.prototype as unknown as { add(slot: unknown): void }
      const adding = vi.spyOn(prototype, 'add')
      await archive.append(watcherArchiveBatch(value, [ids[held]!]))
      const count = adding.mock.calls.length
      adding.mockRestore()
      return count
    }
    expect({ few: await added(5), many: await added(60) }).toEqual({ few: 1, many: 1 })
  })

  it('reads only the batch a lookup by ID needs, however many it holds', async () => {
    /** The archive's batches visited while one request is read by ID, after `held` one-request batches. */
    const visited = async (held: number): Promise<number> => {
      const root = await directory(), value = record(WATCHER_LIVE_CLOSED_REQUESTS + held)
      const ids = archivableWatcherRequests(value)
      const archive = new WatcherArchive(root, () => true)
      for (const id of ids) await archive.append(watcherArchiveBatch(value, [id]))
      const inner = archive as unknown as { slots: unknown[] }
      let visits = 0
      inner.slots = new Proxy(inner.slots, { get(target, property, receiver) { if (typeof property === 'string' && /^\d+$/u.test(property)) visits++; return Reflect.get(target, property, receiver) } })
      expect((await archive.read({ requests: [ids.at(-1)!] })).requests.map(item => item.id)).toEqual([ids.at(-1)])
      return visits
    }
    expect({ few: await visited(5), many: await visited(60) }).toEqual({ few: 0, many: 0 })
  })

  it('gives each request, operation and prompt turn once when a crash left a batch archived twice', async () => {
    const root = await directory(), value = record(260)
    const batch = watcherArchiveBatch(value, archivableWatcherRequests(value))
    const archive = new WatcherArchive(root, () => true)
    await archive.append(batch); await archive.append(batch)
    const work = await new WatcherArchive(root, () => true).read({ requests: [batch.requests[0]!.id] })
    expect(work.requests).toHaveLength(batch.requests.length)
    expect(work.operations).toHaveLength(batch.operations.length)
    expect(work.promptTurns).toHaveLength(batch.promptTurns.length)
    expect(archive.turnPrompts(batch.promptTurns[0]!.id)).toHaveLength(1)
  })
})
