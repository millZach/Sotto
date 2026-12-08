// @vitest-environment node
// A paired host's sounds on the desktop (the plugins plan's slice 12, part 4b): keys that name the host, what main keeps
// of them for while the host is away, the MP3 put together from its parts and checked here, and the router letting the
// host go.
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { SocketHostService } from '../../../src/main/agents/socketHostService'
import { DesktopHostRouter, type DesktopHostConnection } from '../../../src/main/hosts/desktopHostRouter'
import { HostSounds } from '../../../src/main/hosts/hostSounds'
import { emptyDesktopState } from '../../../src/main/hosts/inactiveLocalHost'
import { hostEntityKey } from '../../../src/shared/clientIdentity'
import { SOUND_BYTES_MAX, SOUND_HOST_PART_BYTES, type HostSoundViews, type SoundHostBytes, type SoundHostBytesRequest, type SoundHostNews, type SoundView } from '../../../src/shared/sounds'
import { deferred } from '../../fixtures/deferred'

const FORGE = '33333333-3333-4333-8333-000000000001'
const HERE = '33333333-3333-4333-8333-000000000002'
const KEY = hostEntityKey(FORGE, 'narration')
const VIEW: SoundView = { id: 'narration', name: 'Opening narration', kind: 'speech', state: 'made', cost: 0.02, fileName: 'Opening narration.mp3', bytes: 100 }

/** Forge's connection, whose sounds `views` answers, as the router holds it; `up` says whether it is connected. */
function forge(views: HostSoundViews, up: { value: boolean }): DesktopHostConnection {
  const state = emptyDesktopState(FORGE)
  state.host.connected = true; state.connection = 'connected'
  const service = new SocketHostService({ url: 'http://127.0.0.1:4319', token: 'paired-token', catchUpEvents: false, elevenLabsSounds: true })
  Object.assign(service, { cached: state, features: ['plugin-elevenlabs-sounds'] })
  Object.defineProperty(service, 'pluginElevenLabsSounds', { value: views })
  return { hostId: FORGE, name: 'forge', kind: 'remote', service, detail: async () => null, preview: () => null, available: () => up.value }
}

/** An MP3 frame header and then `length` bytes of `fill`. */
const mp3 = (length: number, fill = 1): Uint8Array => { const bytes = new Uint8Array(4 + length).fill(fill); bytes.set([0xff, 0xfb, 0x90, 0x64]); return bytes }
/** The parts a host hands `file` over in, as `hostSoundViews` cuts them; `spoil` changes one before it goes. */
function parts(file: Uint8Array, spoil?: (answer: NonNullable<SoundHostBytes>, request: SoundHostBytesRequest) => SoundHostBytes) {
  const digest = createHash('sha256').update(file).digest('hex')
  return async (request: SoundHostBytesRequest): Promise<SoundHostBytes> => {
    const end = Math.min(file.byteLength, request.offset + SOUND_HOST_PART_BYTES)
    const answer = { data: Buffer.from(file.subarray(request.offset, end)).toString('base64'), total: file.byteLength, digest }
    return spoil ? spoil(answer, request) : answer
  }
}

/** Views whose reads the test answers, and whose news it sends. */
function hostViews(bytes: HostSoundViews['bytes'] = async () => null) {
  const news = new Set<(item: SoundHostNews) => void>()
  const stop = vi.fn()
  const views = {
    view: vi.fn(async (): Promise<SoundView | null> => VIEW), bytes: vi.fn(bytes),
    subscribe: (listener: (item: SoundHostNews) => void) => { news.add(listener); return () => { stop(); news.delete(listener) } },
  } satisfies HostSoundViews
  return { views, stop, tell: (item: SoundHostNews) => { for (const listener of news) listener(item) } }
}

function sounds(connections: () => DesktopHostConnection[], router?: DesktopHostRouter) {
  const changed = vi.fn()
  const made = new HostSounds({ connections, localHostId: () => HERE, changed,
    subscribeConnected: listener => router?.subscribeConnected(listener) ?? (() => undefined),
    subscribeRemoved: listener => router?.subscribeRemoved(listener) ?? (() => undefined) })
  return { made, changed }
}

describe('a host’s sounds on the desktop', () => {
  it('names a host’s sound by a key that says which host holds it, and this computer’s by its own ID', async () => {
    const host = hostViews()
    const { made } = sounds(() => [forge(host.views, { value: true })])
    expect(made.onHost(KEY)).toEqual({ hostId: FORGE, id: 'narration' })
    expect(made.onHost('narration')).toBeNull()
    expect(made.onHost(hostEntityKey(HERE, 'narration'))).toBeNull()
    await expect(made.view(KEY)).resolves.toEqual({ ...VIEW, id: KEY })
    expect(host.views.view).toHaveBeenCalledWith('narration')
    made.close()
  })

  it('keeps the last view heard for while the host is away, and reads it again once the host is back', async () => {
    const host = hostViews(), up = { value: true }
    const { made, changed } = sounds(() => [forge(host.views, up)])
    host.tell({ threadId: 'thread-1', view: { ...VIEW, cost: 0.03 } })
    expect(changed).toHaveBeenCalledWith({ ...VIEW, id: KEY, cost: 0.03 })
    up.value = false
    await expect(made.view(KEY)).resolves.toMatchObject({ id: KEY, cost: 0.03 })
    expect(host.views.view).not.toHaveBeenCalled()
    await expect(made.bytes(KEY)).resolves.toBeNull()
    up.value = true
    await expect(made.view(KEY)).resolves.toMatchObject({ id: KEY, cost: 0.02 })
    // A host that says it holds no such sound any more takes the kept view with it.
    host.views.view.mockResolvedValueOnce(null)
    await expect(made.view(KEY)).resolves.toBeNull()
    up.value = false
    await expect(made.view(KEY)).resolves.toBeNull()
    made.close()
  })

  it('puts an MP3 together from its parts and checks the whole against its digest', async () => {
    const file = mp3(SOUND_HOST_PART_BYTES + 500, 6)
    const host = hostViews(parts(file))
    const { made } = sounds(() => [forge(host.views, { value: true })])
    const whole = await made.bytes(KEY)
    expect(whole && Buffer.from(whole).equals(Buffer.from(file))).toBe(true)
    expect(host.views.bytes.mock.calls.map(([request]) => request)).toEqual([{ id: 'narration', offset: 0 }, { id: 'narration', offset: SOUND_HOST_PART_BYTES, digest: createHash('sha256').update(file).digest('hex') }])
    expect('digest' in (host.views.bytes.mock.calls[0]?.[0] ?? {})).toBe(false)
    made.close()
  })

  it('takes nothing that does not add up: a part of another file, a short part, a wrong digest, a file past the cap or one that is not an MP3', async () => {
    const file = mp3(SOUND_HOST_PART_BYTES + 500, 6)
    const cases: HostSoundViews['bytes'][] = [
      parts(file, (answer, request) => request.offset > 0 ? { ...answer, digest: 'b'.repeat(64) } : answer),
      parts(file, (answer, request) => request.offset > 0 ? { ...answer, data: answer.data.slice(0, 8) } : answer),
      parts(file, answer => ({ ...answer, digest: 'c'.repeat(64) })),
      parts(file, answer => ({ ...answer, total: SOUND_BYTES_MAX + 1 })),
      parts(new Uint8Array(200).fill(4)),
      async () => { throw new Error('refused') },
    ]
    for (const bytes of cases) {
      const { made } = sounds(() => [forge(hostViews(bytes).views, { value: true })])
      await expect(made.bytes(KEY)).resolves.toBeNull()
      made.close()
    }
  })

  it('keeps no read that answers after newer news, nor one that answers after its host was let go', async () => {
    // Sol's review: a slow read put back an older view, or a removed host's view with its words.
    const up = { value: true }
    const host = hostViews()
    let answer: (view: SoundView) => void = () => undefined
    host.views.view.mockImplementation(() => new Promise<SoundView>(resolve => { answer = resolve }))
    const router = new DesktopHostRouter(emptyDesktopState)
    router.add(forge(host.views, up))
    const { made } = sounds(() => [...router.remoteConnections()], router)
    const key = KEY
    const slow = made.view(key)
    host.tell({ threadId: 'props', view: { ...VIEW, state: 'made' } })
    answer({ ...VIEW, state: 'making' })
    expect((await slow)?.state).toBe('made')
    up.value = false
    expect((await made.view(key))?.state).toBe('made')
    up.value = true
    const late = made.view(key)
    router.remove(FORGE)
    answer({ ...VIEW, state: 'making', words: 'Words of a host let go' })
    expect(await late).toBeNull()
    up.value = false
    expect(await made.view(key)).toBeNull()
    made.close()
  })

  it('stops hearing a host the router lets go, and drops what it kept of it', async () => {
    const router = new DesktopHostRouter(emptyDesktopState)
    const host = hostViews()
    router.add(forge(host.views, { value: true }))
    const { made } = sounds(() => [...router.remoteConnections()], router)
    await expect(made.view(KEY)).resolves.toMatchObject({ id: KEY })
    router.remove(FORGE)
    expect(host.stop).toHaveBeenCalledTimes(1)
    await expect(made.view(KEY)).resolves.toBeNull()
    made.close()
  })

  it('prevents a stale read from overwriting fresh news after an intervening null deletion, and stops news after close', async () => {
    const up = { value: true }
    const host = hostViews()
    const { made, changed } = sounds(() => [forge(host.views, up)])
    // Seed cache first so any version counter starts non-zero.
    host.tell({ threadId: 't1', view: { ...VIEW, cost: 0.01 } })
    const staleGate = deferred<SoundView | null>()
    host.views.view.mockImplementationOnce(() => staleGate.promise)
    const stale = made.view(KEY)
    // Concurrent null read clears cache, then fresh news arrives before the stale read settles.
    host.views.view.mockResolvedValueOnce(null)
    await expect(made.view(KEY)).resolves.toBeNull()
    host.tell({ threadId: 't1', view: { ...VIEW, cost: 0.09 } })
    staleGate.resolve({ ...VIEW, cost: 0.02 })
    await expect(stale).resolves.toMatchObject({ id: KEY, cost: 0.09 })
    up.value = false
    await expect(made.view(KEY)).resolves.toMatchObject({ id: KEY, cost: 0.09 })
    // After close(), host news is ignored.
    const callsBeforeClose = changed.mock.calls.length
    made.close()
    host.tell({ threadId: 't1', view: { ...VIEW, cost: 0.12 } })
    expect(changed).toHaveBeenCalledTimes(callsBeforeClose)
  })

  it('keeps a pending sound read when unrelated sound evictions pass the least-recently-updated cap', async () => {
    const up = { value: true }
    const host = hostViews()
    const { made } = sounds(() => [forge(host.views, up)])
    const pendingGate = deferred<SoundView | null>()
    host.views.view.mockImplementationOnce(() => pendingGate.promise)
    const pending = made.view(KEY)
    for (let i = 0; i <= 2_000; i += 1) host.tell({ threadId: 't1', view: { ...VIEW, id: `s-${i}` } })
    pendingGate.resolve({ ...VIEW, cost: 0.15 })
    await expect(pending).resolves.toMatchObject({ id: KEY, cost: 0.15 })
    up.value = false
    await expect(made.view(KEY)).resolves.toMatchObject({ id: KEY, cost: 0.15 })

    // Overlapping sound reads keep the completed sound when a second slower read settles with an earlier state.
    up.value = true
    const first = deferred<SoundView | null>(), second = deferred<SoundView | null>()
    host.views.view.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise)
    const r1 = made.view(KEY), r2 = made.view(KEY)
    first.resolve({ ...VIEW, state: 'made', cost: 0.2 })
    await expect(r1).resolves.toMatchObject({ id: KEY, state: 'made', cost: 0.2 })
    second.resolve({ ...VIEW, state: 'making', cost: 0.05 })
    await expect(r2).resolves.toMatchObject({ id: KEY, state: 'made', cost: 0.2 })
    up.value = false
    await expect(made.view(KEY)).resolves.toMatchObject({ id: KEY, state: 'made', cost: 0.2 })

    // Earlier null read does not suppress a later overlapping sound read.
    up.value = true
    const nullGate = deferred<SoundView | null>(), doneGate = deferred<SoundView | null>()
    host.views.view.mockImplementationOnce(() => nullGate.promise).mockImplementationOnce(() => doneGate.promise)
    const pNull = made.view(KEY), pDone = made.view(KEY)
    nullGate.resolve(null)
    await expect(pNull).resolves.toBeNull()
    doneGate.resolve({ ...VIEW, state: 'made', cost: 0.25 })
    await expect(pDone).resolves.toMatchObject({ id: KEY, state: 'made', cost: 0.25 })

    // Notify -> settled null -> new read -> made news -> 2,000 evictions -> stale making reply stays invalidated.
    const evictedGate = deferred<SoundView | null>()
    const evictedKey = hostEntityKey(FORGE, 'evicted-sound')
    host.tell({ threadId: 't1', view: { ...VIEW, id: 'evicted-sound', state: 'making' } })
    host.views.view.mockResolvedValueOnce(null)
    await expect(made.view(evictedKey)).resolves.toBeNull()
    host.views.view.mockImplementationOnce(() => evictedGate.promise)
    const pEvicted = made.view(evictedKey)
    host.tell({ threadId: 't1', view: { ...VIEW, id: 'evicted-sound', state: 'made' } })
    for (let i = 0; i <= 2_000; i += 1) host.tell({ threadId: 't1', view: { ...VIEW, id: `ev-${i}` } })
    evictedGate.resolve({ ...VIEW, id: 'evicted-sound', state: 'making', cost: 0.3 })
    await expect(pEvicted).resolves.toBeNull()
    up.value = false
    await expect(made.view(evictedKey)).resolves.toBeNull()

    // Already-cached key that receives newer news and is then evicted stays invalidated when the old read settles.
    up.value = true
    const cachedKey = hostEntityKey(FORGE, 'cached-then-evicted')
    host.tell({ threadId: 't1', view: { ...VIEW, id: 'cached-then-evicted', state: 'making', words: 'old words' } })
    const staleCachedGate = deferred<SoundView | null>()
    host.views.view.mockImplementationOnce(() => staleCachedGate.promise)
    const pStaleCached = made.view(cachedKey)
    host.tell({ threadId: 't1', view: { ...VIEW, id: 'cached-then-evicted', state: 'made', words: undefined } })
    for (let i = 0; i < 2_000; i += 1) host.tell({ threadId: 't1', view: { ...VIEW, id: `ev2-${i}` } })
    staleCachedGate.resolve({ ...VIEW, id: 'cached-then-evicted', state: 'making', words: 'old words' })
    await expect(pStaleCached).resolves.toBeNull()
    up.value = false
    await expect(made.view(cachedKey)).resolves.toBeNull()

    // Notify -> settled null -> making news -> slow read -> 2,000 evictions -> made news keeps made and discards stale making.
    up.value = true
    const renotifiedKey = hostEntityKey(FORGE, 'null-then-evicted-then-made')
    host.tell({ threadId: 't1', view: { ...VIEW, id: 'null-then-evicted-then-made', state: 'making' } })
    host.views.view.mockResolvedValueOnce(null)
    await expect(made.view(renotifiedKey)).resolves.toBeNull()
    host.tell({ threadId: 't1', view: { ...VIEW, id: 'null-then-evicted-then-made', state: 'making' } })
    const renotifiedGate = deferred<SoundView | null>()
    host.views.view.mockImplementationOnce(() => renotifiedGate.promise)
    const pRenotified = made.view(renotifiedKey)
    for (let i = 0; i < 2_000; i += 1) host.tell({ threadId: 't1', view: { ...VIEW, id: `ev3-${i}` } })
    host.tell({ threadId: 't1', view: { ...VIEW, id: 'null-then-evicted-then-made', state: 'made', cost: 0.4 } })
    renotifiedGate.resolve({ ...VIEW, id: 'null-then-evicted-then-made', state: 'making', cost: 0.05 })
    await expect(pRenotified).resolves.toMatchObject({ id: renotifiedKey, state: 'made', cost: 0.4 })
    up.value = false
    await expect(made.view(renotifiedKey)).resolves.toMatchObject({ id: renotifiedKey, state: 'made', cost: 0.4 })

    // Filling the 2,000-entry cache, deleting one other sound via null, and adding one new sound preserves the
    // oldest cached sound's pending read behavior (both direct reply acceptance and fresher-news supersession).
    for (const scenario of ['direct-made', 'news-supersedes'] as const) {
      const h = hostViews()
      const connUp = { value: true }
      const { made: full } = sounds(() => [forge(h.views, connUp)])
      const oldestKey = hostEntityKey(FORGE, 'oldest-k')
      const otherKey = hostEntityKey(FORGE, 'other-j')
      h.tell({ threadId: 't1', view: { ...VIEW, id: 'oldest-k', state: 'making', words: 'old words' } })
      h.tell({ threadId: 't1', view: { ...VIEW, id: 'other-j', state: 'made' } })
      for (let i = 0; i < 1_998; i += 1) h.tell({ threadId: 't1', view: { ...VIEW, id: `fill-${i}` } })
      const oldestGate = deferred<SoundView | null>()
      h.views.view.mockImplementationOnce(() => oldestGate.promise)
      const pendingOldest = full.view(oldestKey)
      h.views.view.mockResolvedValueOnce(null)
      await expect(full.view(otherKey)).resolves.toBeNull()
      h.tell({ threadId: 't1', view: { ...VIEW, id: 'one-new' } })
      if (scenario === 'direct-made') {
        oldestGate.resolve({ ...VIEW, id: 'oldest-k', state: 'made', cost: 0.5 })
        await expect(pendingOldest).resolves.toMatchObject({ id: oldestKey, state: 'made', cost: 0.5 })
        connUp.value = false
        await expect(full.view(oldestKey)).resolves.toMatchObject({ id: oldestKey, state: 'made', cost: 0.5 })
      } else {
        h.tell({ threadId: 't1', view: { ...VIEW, id: 'oldest-k', state: 'made', words: undefined, cost: 0.6 } })
        oldestGate.resolve({ ...VIEW, id: 'oldest-k', state: 'making', words: 'old words' })
        await expect(pendingOldest).resolves.toMatchObject({ id: oldestKey, state: 'made', cost: 0.6 })
        connUp.value = false
        const offline = await full.view(oldestKey)
        expect(offline).toMatchObject({ id: oldestKey, state: 'made', cost: 0.6 })
        expect(offline?.words).toBeUndefined()
      }
      full.close()
    }

    // Same-sound null + one unrelated insert at capacity still keeps the invalidation for the delayed read.
    const sameHost = hostViews()
    const sameUp = { value: true }
    const { made: sameMade } = sounds(() => [forge(sameHost.views, sameUp)])
    for (let i = 0; i < 1_999; i += 1) sameHost.tell({ threadId: 't1', view: { ...VIEW, id: `pre-${i}` } })
    const targetKey = hostEntityKey(FORGE, 'same-null')
    const delayedGate = deferred<SoundView | null>()
    sameHost.views.view.mockImplementationOnce(() => delayedGate.promise)
    const delayed = sameMade.view(targetKey)
    sameHost.tell({ threadId: 't1', view: { ...VIEW, id: 'same-null', state: 'made', words: undefined } })
    sameHost.views.view.mockResolvedValueOnce(null)
    await expect(sameMade.view(targetKey)).resolves.toBeNull()
    sameHost.tell({ threadId: 't1', view: { ...VIEW, id: 'unrelated-extra' } })
    delayedGate.resolve({ ...VIEW, id: 'same-null', state: 'making', words: 'cleared words' })
    await expect(delayed).resolves.toBeNull()
    sameUp.value = false
    await expect(sameMade.view(targetKey)).resolves.toBeNull()
    sameMade.close()

    // Repeated null reads do not accumulate unkept version entries after their reads settle.
    const leakHost = hostViews()
    const { made: leakMade } = sounds(() => [forge(leakHost.views, { value: true })])
    for (let i = 0; i < 2_100; i += 1) {
      leakHost.tell({ threadId: 't1', view: { ...VIEW, id: `null-${i}` } })
      leakHost.views.view.mockResolvedValueOnce(null)
      await expect(leakMade.view(hostEntityKey(FORGE, `null-${i}`))).resolves.toBeNull()
    }
    const internal = leakMade as unknown as { kept: Map<string, SoundView>; hostReads: Map<string, unknown>; keyReads: Map<string, unknown> }
    expect(internal.kept.size).toBe(0)
    expect(internal.hostReads.size).toBe(0)
    expect(internal.keyReads.size).toBe(0)
    leakMade.close()
    made.close()
  })
})
