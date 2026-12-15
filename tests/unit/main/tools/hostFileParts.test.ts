// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { HELD_FILE_MS, heldFileParts, orderedHostNews } from '../../../../src/main/tools/hostFileParts'

type Request = { readonly id: string; readonly offset: number; readonly digest?: string }
const sameId = (a: Request, b: Request): boolean => a.id === b.id

describe('held file parts for a host', () => {
  it('drops a held file after a minute so a later part reads it again', async () => {
    vi.useFakeTimers()
    try {
      let reads = 0
      const payload = new Uint8Array([1, 2, 3, 4, 5, 6])
      const files = heldFileParts<Request>(sameId, async () => { reads += 1; return payload }, 4)

      const first = await files.bytes({ id: 'a', offset: 0 }, 'client-1')
      expect(first).not.toBeNull()
      expect(reads).toBe(1)

      // Within the hold window, a continuation reuses the held bytes without reading again.
      const second = await files.bytes({ id: 'a', offset: 4, digest: first!.digest }, 'client-1')
      expect(second).not.toBeNull()
      expect(reads).toBe(1)

      // After a minute, the held file expires and the next continuation reads fresh bytes.
      await files.bytes({ id: 'a', offset: 0 }, 'client-1')
      expect(reads).toBe(2)
      vi.advanceTimersByTime(HELD_FILE_MS)
      await files.bytes({ id: 'a', offset: 4, digest: first!.digest }, 'client-1')
      expect(reads).toBe(3)
      files.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('sets no hold timer for a file that fits in one part', async () => {
    vi.useFakeTimers()
    try {
      const files = heldFileParts<Request>(sameId, async () => new Uint8Array([9, 8]), 4)
      const part = await files.bytes({ id: 'small', offset: 0 }, 'client-1')
      expect(part?.total).toBe(2)
      expect(vi.getTimerCount()).toBe(0)
      files.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('lets go of a held file when a part is asked for past its end', async () => {
    let reads = 0
    const files = heldFileParts<Request>(sameId, async () => { reads += 1; return new Uint8Array([1, 2, 3, 4, 5, 6]) }, 4)
    const first = await files.bytes({ id: 'a', offset: 0 }, 'client-1')
    await expect(files.bytes({ id: 'a', offset: 10, digest: first!.digest }, 'client-1')).resolves.toBeNull()
    await files.bytes({ id: 'a', offset: 4, digest: first!.digest }, 'client-1')
    expect(reads).toBe(2)
    files.close()
  })

  it('refuses a negative or NaN offset without dropping the file it holds', async () => {
    let reads = 0
    const files = heldFileParts<Request>(sameId, async () => { reads += 1; return new Uint8Array([1, 2, 3, 4, 5, 6]) }, 4)
    const first = await files.bytes({ id: 'a', offset: 0 }, 'client-1')
    await expect(files.bytes({ id: 'a', offset: -1, digest: first!.digest }, 'client-1')).resolves.toBeNull()
    await expect(files.bytes({ id: 'a', offset: Number.NaN, digest: first!.digest }, 'client-1')).resolves.toBeNull()
    const second = await files.bytes({ id: 'a', offset: 4, digest: first!.digest }, 'client-1')
    expect(second).not.toBeNull()
    expect(reads).toBe(1)
    files.close()
  })

  it('refuses a later part whose digest does not match, whether held or read fresh', async () => {
    let payload = new Uint8Array([1, 2, 3, 4, 5, 6])
    const files = heldFileParts<Request>(sameId, async () => payload, 4)
    const first = await files.bytes({ id: 'a', offset: 0 }, 'client-1')
    // Mismatched digest while held drops the hold and re-reads; fresh digest still disagrees and is refused.
    await expect(files.bytes({ id: 'a', offset: 4, digest: '0'.repeat(64) }, 'client-1')).resolves.toBeNull()
    // File changed on disk with nothing held: stale digest from part 0 is refused on fresh read.
    payload = new Uint8Array([9, 9, 9, 9, 9, 9])
    await expect(files.bytes({ id: 'a', offset: 4, digest: first!.digest }, 'client-1')).resolves.toBeNull()
    files.close()
  })

  it('keeps the newer read’s hold when an older read finishes later, with one active timer', async () => {
    vi.useFakeTimers()
    try {
      let reads = 0
      const resolvers: Array<(bytes: Uint8Array | null) => void> = []
      const files = heldFileParts<Request>(sameId, () => { reads += 1; return new Promise(resolve => { resolvers.push(resolve) }) }, 2)

      const slow = files.bytes({ id: 'old', offset: 0 }, 'client-1')
      const fast = files.bytes({ id: 'new', offset: 0 }, 'client-1')
      // Newer read finishes first and holds 'new'; older read finishes later and must not replace it.
      resolvers[1]!(new Uint8Array([5, 6, 7, 8]))
      const fastPart = await fast
      resolvers[0]!(new Uint8Array([1, 2, 3, 4]))
      await slow

      expect(vi.getTimerCount()).toBe(1)
      const continuation = await files.bytes({ id: 'new', offset: 2, digest: fastPart!.digest }, 'client-1')
      expect(continuation).not.toBeNull()
      expect(reads).toBe(2)
      files.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops an in-flight read when closed and leaves no active timer', async () => {
    vi.useFakeTimers()
    try {
      let release!: (bytes: Uint8Array | null) => void
      const files = heldFileParts<Request>(sameId, () => new Promise(resolve => { release = resolve }), 2)

      const pending = files.bytes({ id: 'a', offset: 0 }, 'client-1')
      files.close()
      release(new Uint8Array([1, 2, 3, 4]))
      await expect(pending).resolves.toBeNull()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('ordered host news', () => {
  it('delivers queued news in order and keeps going when one listener throws', async () => {
    const seen: string[] = []
    const news = orderedHostNews<string>()
    news.subscribe(() => { throw new Error('boom') })
    news.subscribe(item => { seen.push(item) })

    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    news.enqueue(async () => { await firstGate; return 'first' })
    news.enqueue(async () => 'second')
    releaseFirst()
    await expect.poll(() => seen).toEqual(['first', 'second'])
    news.close()
  })
})
