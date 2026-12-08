// @vitest-environment node
// A paired host's 3D models on the desktop (the Meshy plan's ticket 6, part 2): what main keeps of them for while the host
// is away, against a removal that lands while a read is on its way, and against the router letting the host go.
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { SocketHostService } from '../../../src/main/agents/socketHostService'
import { DesktopHostRouter, type DesktopHostConnection } from '../../../src/main/hosts/desktopHostRouter'
import { HOST_ASSET_KEPT_VIEWS } from '../../../src/main/hosts/hostAssetViews'
import { HostModels3d } from '../../../src/main/hosts/hostModels3d'
import { emptyDesktopState } from '../../../src/main/hosts/inactiveLocalHost'
import { hostEntityKey } from '../../../src/shared/clientIdentity'
import { MODEL_3D_HOST_BYTES_MAX, MODEL_3D_HOST_PART_BYTES, type HostModelViews, type Model3dHostBytes, type Model3dHostBytesRequest, type Model3dHostNews, type Model3dListed, type Model3dRemoval, type Model3dView } from '../../../src/shared/models3d'
import { deferred } from '../../fixtures/deferred'

const FORGE = '33333333-3333-4333-8333-000000000001'
const FORGE_B = '33333333-3333-4333-8333-000000000002'
const KEY = hostEntityKey(FORGE, 'barrel')
const VIEW: Model3dView = { id: 'barrel', name: 'Oak barrel', source: 'words', state: 'done', credits: 30, folder: 'models', files: [{ name: 'Oak barrel.glb', bytes: 100 }] }
const LISTED: Model3dListed = { ...VIEW, threadId: 'thread-1', account: 'Studio', askedAt: '2026-11-15T10:00:00.000Z' }

/** Forge's connection, whose 3D models `views` answers, as the router holds it; `up` says whether it is connected. */
function forge(views: HostModelViews, up: { value: boolean }, hostId = FORGE, name = 'forge'): DesktopHostConnection {
  const state = emptyDesktopState(hostId)
  state.host.connected = true; state.connection = 'connected'
  const service = new SocketHostService({ url: 'http://127.0.0.1:4319', token: 'paired-token', catchUpEvents: false, meshyModels: true })
  Object.assign(service, { cached: state, features: ['plugin-meshy-models'] })
  Object.defineProperty(service, 'pluginMeshyModels', { value: views })
  return { hostId, name, kind: 'remote', service, detail: async () => null, preview: () => null, available: () => up.value }
}

/** Views whose reads the test answers, and whose news it sends. */
function hostViews(bytes: HostModelViews['bytes'] = async () => null) {
  const news = new Set<(item: Model3dHostNews) => void>()
  const stop = vi.fn()
  const views = {
    list: vi.fn(async (): Promise<Model3dListed[]> => [LISTED]), view: vi.fn(async (): Promise<Model3dView | null> => VIEW),
    bytes: vi.fn(bytes), remove: vi.fn(async (): Promise<Model3dRemoval> => 'files-there'),
    subscribe: (listener: (item: Model3dHostNews) => void) => { news.add(listener); return () => { stop(); news.delete(listener) } },
  } satisfies HostModelViews
  return { views, stop, tell: (item: Model3dHostNews) => { for (const listener of news) listener(item) } }
}

/** A minimal valid PNG signature padded to `length` bytes. */
const png = (length: number): Uint8Array => {
  const bytes = new Uint8Array(8 + length).fill(7)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return bytes
}

function modelParts(file: Uint8Array, spoil?: (answer: NonNullable<Model3dHostBytes>, request: Model3dHostBytesRequest) => Model3dHostBytes) {
  const digest = createHash('sha256').update(file).digest('hex')
  return async (request: Model3dHostBytesRequest): Promise<Model3dHostBytes> => {
    const end = Math.min(file.byteLength, request.offset + MODEL_3D_HOST_PART_BYTES)
    const answer = { data: Buffer.from(file.subarray(request.offset, end)).toString('base64'), total: file.byteLength, digest }
    return spoil ? spoil(answer, request) : answer
  }
}

function models(connections: () => DesktopHostConnection[], router?: DesktopHostRouter) {
  const changed = vi.fn(), removed = vi.fn()
  const made = new HostModels3d({ connections, localHostId: () => undefined, changed, removed,
    subscribeConnected: listener => router?.subscribeConnected(listener) ?? (() => undefined),
    subscribeRemoved: listener => router?.subscribeRemoved(listener) ?? (() => undefined) })
  return { made, changed, removed }
}

describe('a host’s 3D models kept on the desktop', () => {
  it('puts back no view a read brought after its record went, and says nothing of it once the host is away', async () => {
    const host = hostViews(), up = { value: true }
    const connection = forge(host.views, up)
    const { made } = models(() => [connection])
    const reading = deferred<Model3dView | null>()
    host.views.view.mockImplementationOnce(() => reading.promise)
    const read = made.view(KEY)
    // The record goes while the read is on its way, and the read then answers with what it found before.
    host.tell({ removed: ['barrel'] })
    reading.resolve(VIEW)
    await expect(read).resolves.toBeNull()
    up.value = false
    await expect(made.view(KEY)).resolves.toBeNull()
  })

  it('lists no record that went while the list was read, and keeps none of it', async () => {
    const host = hostViews(), up = { value: true }
    const connection = forge(host.views, up)
    const { made } = models(() => [connection])
    const reading = deferred<Model3dListed[]>()
    host.views.list.mockImplementationOnce(() => reading.promise)
    const listing = made.list()
    host.tell({ removed: ['barrel'] })
    reading.resolve([LISTED])
    await expect(listing).resolves.toEqual([])
    up.value = false
    await expect(made.view(KEY)).resolves.toBeNull()
  })

  it('lets go of a change the host sent after the record’s removal', () => {
    const host = hostViews()
    const connection = forge(host.views, { value: true })
    const { changed, removed } = models(() => [connection])
    host.tell({ removed: ['barrel'] })
    host.tell({ changed: { threadId: 'thread-1', view: { ...VIEW, credits: 40 } } })
    expect(removed).toHaveBeenCalledWith([KEY])
    expect(changed).not.toHaveBeenCalled()
  })

  it('stops hearing a host the router lets go, and drops what it kept of it', async () => {
    const router = new DesktopHostRouter(emptyDesktopState)
    const host = hostViews()
    router.add(forge(host.views, { value: true }))
    const { made } = models(() => [...router.remoteConnections()], router)
    await expect(made.view(KEY)).resolves.toMatchObject({ id: KEY })
    router.remove(FORGE)
    expect(host.stop).toHaveBeenCalledTimes(1)
    await expect(made.view(KEY)).resolves.toBeNull()
    made.close()
  })

  it('guards slow view and list reads against newer news, overlapping reads, host removal, and replaced connections', async () => {
    const router = new DesktopHostRouter(emptyDesktopState)
    const up = { value: true }
    const host = hostViews()
    router.add(forge(host.views, up))
    const { made } = models(() => [...router.remoteConnections()], router)

    // 1. Overlapping view() calls: valid reply survives a newer transport failure in both completion orders.
    const valid1 = deferred<Model3dView | null>(), fail1 = deferred<Model3dView | null>()
    host.views.view.mockImplementationOnce(() => valid1.promise).mockImplementationOnce(() => fail1.promise)
    const o1 = made.view(KEY), o2 = made.view(KEY)
    valid1.resolve({ ...VIEW, state: 'done', credits: 30 })
    await expect(o1).resolves.toMatchObject({ id: KEY, credits: 30 })
    fail1.reject(new Error('network'))
    await expect(o2).resolves.toMatchObject({ id: KEY, credits: 30 })
    up.value = false
    await expect(made.view(KEY)).resolves.toMatchObject({ id: KEY, credits: 30 })
    up.value = true

    // Empty cache + transport failure arriving first still accepts the older valid reply.
    host.views.view.mockResolvedValueOnce(null)
    await expect(made.view(KEY)).resolves.toBeNull()
    const valid2 = deferred<Model3dView | null>(), fail2 = deferred<Model3dView | null>()
    host.views.view.mockImplementationOnce(() => valid2.promise).mockImplementationOnce(() => fail2.promise)
    const e1 = made.view(KEY), e2 = made.view(KEY)
    fail2.reject(new Error('timeout'))
    await expect(e2).resolves.toBeNull()
    valid2.resolve({ ...VIEW, state: 'done', credits: 35 })
    await expect(e1).resolves.toMatchObject({ id: KEY, credits: 35 })
    up.value = false
    await expect(made.view(KEY)).resolves.toMatchObject({ id: KEY, credits: 35 })
    up.value = true

    // 2. Older gallery list finishing before a later direct view() never suppresses the fresher direct read.
    const slowList = deferred<Model3dListed[]>(), freshView = deferred<Model3dView | null>()
    host.views.list.mockImplementationOnce(() => slowList.promise)
    host.views.view.mockImplementationOnce(() => freshView.promise)
    const listing = made.list()
    const directRead = made.view(KEY)
    slowList.resolve([{ ...LISTED, files: [{ name: 'Oak barrel.glb', bytes: 100 }] }])
    await listing
    freshView.resolve({ ...VIEW, files: [] })
    await expect(directRead).resolves.toMatchObject({ id: KEY, files: [] })
    up.value = false
    await expect(made.view(KEY)).resolves.toMatchObject({ id: KEY, files: [] })
    up.value = true

    // Earlier null read does not suppress a later overlapping read that returns the completed model.
    const nullRead = deferred<Model3dView | null>(), doneRead = deferred<Model3dView | null>()
    host.views.view.mockImplementationOnce(() => nullRead.promise).mockImplementationOnce(() => doneRead.promise)
    const pNull = made.view(KEY), pDone = made.view(KEY)
    nullRead.resolve(null)
    await expect(pNull).resolves.toBeNull()
    doneRead.resolve({ ...VIEW, credits: 65 })
    await expect(pDone).resolves.toMatchObject({ id: KEY, credits: 65 })
    up.value = false
    await expect(made.view(KEY)).resolves.toMatchObject({ id: KEY, credits: 65 })
    up.value = true

    // 3. list() strips list-only fields from offline view(), and forgetting a host excludes its rows even after it answers.
    host.views.list.mockResolvedValueOnce([{ ...LISTED, id: 'fresh-listed', state: 'done', credits: 25 }])
    const listedRows = await made.list()
    expect(listedRows).toEqual([expect.objectContaining({ id: hostEntityKey(FORGE, 'fresh-listed'), credits: 25, account: 'Studio', askedAt: LISTED.askedAt, computer: 'forge' })])
    up.value = false
    const offlineListed = await made.view(hostEntityKey(FORGE, 'fresh-listed'))
    expect(offlineListed).toMatchObject({ id: hostEntityKey(FORGE, 'fresh-listed'), credits: 25 })
    expect(offlineListed).not.toHaveProperty('account')
    expect(offlineListed).not.toHaveProperty('askedAt')
    up.value = true

    // 4. Reconnecting a host (router.replace) stops old news while preserving cached views if an old read rejects.
    host.tell({ changed: { threadId: 'thread-1', view: { ...VIEW, credits: 50 } } })
    const oldRead = deferred<Model3dView | null>()
    host.views.view.mockImplementationOnce(() => oldRead.promise)
    const fromOldConn = made.view(KEY)
    const hostNew = hostViews()
    router.replace(forge(hostNew.views, { value: true }))
    expect(host.stop).toHaveBeenCalledTimes(1)
    oldRead.reject(new Error('old connection closed'))
    await expect(fromOldConn).resolves.toMatchObject({ id: KEY, credits: 50 })

    // 5. Multi-host list: forgetting host A after A answers and before B settles excludes A from the gallery and offline cache.
    const upB = { value: true }
    const hostB = hostViews()
    router.add(forge(hostB.views, upB, FORGE_B, 'forge-b'))
    const listA = deferred<Model3dListed[]>(), listB = deferred<Model3dListed[]>()
    hostNew.views.list.mockImplementationOnce(() => listA.promise)
    hostB.views.list.mockImplementationOnce(() => listB.promise)
    const multi = made.list()
    listA.resolve([LISTED])
    await new Promise(resolve => setImmediate(resolve))
    router.remove(FORGE)
    listB.resolve([{ ...LISTED, id: 'crate' }])
    const combined = await multi
    expect(combined.map(row => row.id)).toEqual([hostEntityKey(FORGE_B, 'crate')])
    await expect(made.view(KEY)).resolves.toBeNull()

    // 6. remove() returning 'no-record' marks the key gone and evicts the offline cache.
    const keyB = hostEntityKey(FORGE_B, 'crate')
    hostB.views.remove.mockResolvedValueOnce('no-record')
    await expect(made.remove(keyB)).resolves.toBe('no-record')
    upB.value = false
    await expect(made.view(keyB)).resolves.toBeNull()
    made.close()
  })

  it('handles synchronous initial subscribe notifications and enforces the 2,000-view least-recently-updated cap', async () => {
    const up = { value: true }
    const syncViews: HostModelViews = {
      list: async () => [],
      view: async () => null,
      bytes: async () => null,
      remove: async () => 'no-record',
      subscribe: listener => {
        listener({ changed: { threadId: 'thread-1', view: VIEW } })
        return () => undefined
      },
    }
    const changed = vi.fn(), removed = vi.fn()
    const syncModels = new HostModels3d({
      connections: () => [forge(syncViews, up)],
      subscribeConnected: () => () => undefined,
      subscribeRemoved: () => () => undefined,
      localHostId: () => undefined,
      changed,
      removed,
    })
    expect(changed).toHaveBeenCalledWith({ ...VIEW, id: KEY })
    syncModels.close()

    // Evicts oldest cached view once HOST_ASSET_KEPT_VIEWS is exceeded, while unrelated evictions never suppress
    // an in-flight view() and multi-host list() preserves immediate arrival-order caching.
    const hostA = hostViews(), hostB = hostViews()
    const upA = { value: true }, upB = { value: true }
    const { made } = models(() => [forge(hostA.views, upA, FORGE, 'forge'), forge(hostB.views, upB, FORGE_B, 'forge-b')])

    // Unrelated evictions on host B while host A's view() is pending never discard A's valid reply.
    const slowA = deferred<Model3dView | null>()
    hostA.views.view.mockImplementationOnce(() => slowA.promise)
    const readA = made.view(KEY)
    for (let i = 0; i <= HOST_ASSET_KEPT_VIEWS; i += 1) {
      hostB.tell({ changed: { threadId: 't', view: { ...VIEW, id: `m-${i}` } } })
    }
    slowA.resolve({ ...VIEW, credits: 35 })
    await expect(readA).resolves.toMatchObject({ id: KEY, credits: 35 })
    upA.value = false; upB.value = false
    await expect(made.view(KEY)).resolves.toMatchObject({ id: KEY, credits: 35 })
    await expect(made.view(hostEntityKey(FORGE_B, 'm-0'))).resolves.toBeNull()
    await expect(made.view(hostEntityKey(FORGE_B, `m-${HOST_ASSET_KEPT_VIEWS}`))).resolves.toMatchObject({ id: hostEntityKey(FORGE_B, `m-${HOST_ASSET_KEPT_VIEWS}`) })
    upA.value = true; upB.value = true

    // Arrival-order caching: B returns 2,000 models first, A returns 1 model second -> A's model stays cached.
    const listA = deferred<Model3dListed[]>(), listB = deferred<Model3dListed[]>()
    hostA.views.list.mockImplementationOnce(() => listA.promise)
    hostB.views.list.mockImplementationOnce(() => listB.promise)
    const multi = made.list()
    listB.resolve(Array.from({ length: HOST_ASSET_KEPT_VIEWS }, (_, i) => ({ ...LISTED, id: `b-${i}` })))
    await new Promise(resolve => setImmediate(resolve))
    listA.resolve([{ ...LISTED, id: 'a-last', credits: 91 }])
    await expect(multi).resolves.toHaveLength(HOST_ASSET_KEPT_VIEWS + 1)
    upA.value = false; upB.value = false
    await expect(made.view(hostEntityKey(FORGE, 'a-last'))).resolves.toMatchObject({ id: hostEntityKey(FORGE, 'a-last'), credits: 91 })
    await expect(made.view(hostEntityKey(FORGE_B, 'b-0'))).resolves.toBeNull()
    made.close()
  })

  it('reassembles and verifies multi-part still bytes and rejects tampered parts or non-raster payloads', async () => {
    const image = png(MODEL_3D_HOST_PART_BYTES + 128)
    const host = hostViews(modelParts(image))
    const { made } = models(() => [forge(host.views, { value: true })])
    const whole = await made.bytes({ id: KEY, part: 'still' })
    expect(whole && Buffer.from(whole).equals(Buffer.from(image))).toBe(true)
    const firstReq = host.views.bytes.mock.calls[0]?.[0]
    expect(firstReq).toEqual({ id: 'barrel', part: 'still', offset: 0 })
    expect('digest' in (firstReq ?? {})).toBe(false)
    expect(host.views.bytes.mock.calls[1]?.[0]).toEqual({ id: 'barrel', part: 'still', offset: MODEL_3D_HOST_PART_BYTES, digest: createHash('sha256').update(image).digest('hex') })
    made.close()

    const badCases: HostModelViews['bytes'][] = [
      modelParts(image, (answer, req) => req.offset > 0 ? { ...answer, digest: 'a'.repeat(64) } : answer),
      modelParts(image, (answer, req) => req.offset > 0 ? { ...answer, total: answer.total + 1 } : answer),
      modelParts(image, answer => ({ ...answer, total: MODEL_3D_HOST_BYTES_MAX + 1 })),
      modelParts(new Uint8Array(64).fill(5)),
    ]
    for (const bad of badCases) {
      const { made: badModels } = models(() => [forge(hostViews(bad).views, { value: true })])
      await expect(badModels.bytes({ id: KEY, part: 'still' })).resolves.toBeNull()
      badModels.close()
    }
  })
})
