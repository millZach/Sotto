// @vitest-environment node
import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { z } from 'zod'
import { afterEach, describe, expect, it } from 'vitest'

import { AtomicJsonStore, parseEntries, removeMatchingFiles } from '../../../src/main/storage/atomicJsonStore'

const roots: string[] = []

const exampleSchema = z.object({ value: z.string() })
type Example = z.infer<typeof exampleSchema>

function createStore(
  filePath: string,
  now: () => number = Date.now,
  createId: () => string = () => 'test-id',
): AtomicJsonStore<Example> {
  return new AtomicJsonStore(
    filePath,
    (input) => exampleSchema.parse(input),
    () => ({ value: 'default' }),
    now,
    createId,
  )
}

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sotto-atomic-store-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('AtomicJsonStore', () => {
  it('returns a fresh default for a missing file without creating it', async () => {
    const filePath = join(await createRoot(), 'nested', 'store.json')
    let defaultNumber = 0
    const store = new AtomicJsonStore(
      filePath,
      (input) => exampleSchema.parse(input),
      () => ({ value: `default-${++defaultNumber}` }),
    )

    const first = await store.read()
    const second = await store.read()

    expect(first).toEqual({ value: 'default-1' })
    expect(second).toEqual({ value: 'default-2' })
    expect(first).not.toBe(second)
    expect(await store.exists()).toBe(false)
  })

  it('reads UTF-8 JSON through the supplied parser', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    await writeFile(filePath, '{"value":"persisted"}\n', 'utf8')

    await expect(createStore(filePath).read()).resolves.toEqual({ value: 'persisted' })
  })

  it('peeks valid UTF-8 JSON without changing the file', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    const originalBytes = Buffer.from('{\r\n  "value": "persisted"\r\n}\r\n', 'utf8')
    await writeFile(filePath, originalBytes)

    await expect(createStore(filePath).peek()).resolves.toEqual({ value: 'persisted' })

    expect(await readFile(filePath)).toEqual(originalBytes)
    expect(await readdir(root)).toEqual(['store.json'])
  })

  it('returns fresh defaults when peeking a missing file without creating it', async () => {
    const filePath = join(await createRoot(), 'nested', 'store.json')
    let defaultNumber = 0
    const store = new AtomicJsonStore(
      filePath,
      (input) => exampleSchema.parse(input),
      () => ({ value: `default-${++defaultNumber}` }),
    )

    const first = await store.peek()
    const second = await store.peek()

    expect(first).toEqual({ value: 'default-1' })
    expect(second).toEqual({ value: 'default-2' })
    expect(first).not.toBe(second)
    expect(await store.exists()).toBe(false)
  })

  it('peeks syntax-corrupt input without changing its exact bytes or creating siblings', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    const corruptBytes = Buffer.from([0xff, 0xfe, 0x7b, 0x22, 0x76, 0x61, 0x6c, 0x75, 0x65])
    await writeFile(filePath, corruptBytes)

    await expect(createStore(filePath).peek()).resolves.toEqual({ value: 'default' })

    expect(await readFile(filePath)).toEqual(corruptBytes)
    expect(await readdir(root)).toEqual(['store.json'])
  })

  it('peeks semantically invalid JSON without changing its exact bytes or creating siblings', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    const corruptBytes = Buffer.from('{\r\n  "value": 42\r\n}\r\n', 'utf8')
    await writeFile(filePath, corruptBytes)

    await expect(createStore(filePath).peek()).resolves.toEqual({ value: 'default' })

    expect(await readFile(filePath)).toEqual(corruptBytes)
    expect(await readdir(root)).toEqual(['store.json'])
  })

  it('backs up syntax-corrupt input with its exact bytes and returns a default', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    const corruptBytes = Buffer.from([0xff, 0xfe, 0x7b, 0x22, 0x76, 0x61, 0x6c, 0x75, 0x65])
    await writeFile(filePath, corruptBytes)
    const store = createStore(filePath, () => 1_725_000_000_001)

    await expect(store.read()).resolves.toEqual({ value: 'default' })

    expect(await readFile(`${filePath}.corrupt-1725000000001-test-id`)).toEqual(corruptBytes)
    expect(await store.exists()).toBe(false)
  })

  it('backs up semantically invalid JSON and preserves its exact formatting', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    const corruptBytes = Buffer.from('{\r\n  "value": 42\r\n}\r\n', 'utf8')
    await writeFile(filePath, corruptBytes)
    const store = createStore(filePath, () => 1_725_000_000_002)

    await expect(store.read()).resolves.toEqual({ value: 'default' })

    expect(await readFile(`${filePath}.corrupt-1725000000002-test-id`)).toEqual(corruptBytes)
    expect(await store.exists()).toBe(false)
  })

  it('creates parent directories and writes indented JSON with a trailing newline', async () => {
    const root = await createRoot()
    const filePath = join(root, 'deeply', 'nested', 'store.json')
    const store = createStore(filePath)

    await store.write({ value: 'saved' })

    expect(await readFile(filePath, 'utf8')).toBe('{\n  "value": "saved"\n}\n')
    if (process.platform !== 'win32') {
      expect((await stat(filePath)).mode & 0o777).toBe(0o600)
    }
  })

  it('atomically replaces an existing document without leaving a temporary sibling', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    const store = createStore(filePath)
    await store.write({ value: 'old' })

    await store.write({ value: 'new' })

    expect(await readFile(filePath, 'utf8')).toBe('{\n  "value": "new"\n}\n')
    expect(await readdir(root)).toEqual(['store.json'])
  })

  it('retries an occupied temporary candidate without deleting its bytes', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    const occupiedBytes = Buffer.from('pre-existing temporary bytes', 'utf8')
    const occupiedPath = `${filePath}.tmp-${process.pid}-occupied-temp`
    const freshPath = `${filePath}.tmp-${process.pid}-fresh-temp`
    await writeFile(occupiedPath, occupiedBytes)
    const ids = ['occupied-temp', 'fresh-temp']
    const store = createStore(filePath, Date.now, () => ids.shift() ?? 'unexpected-id')
    let writeSucceeded = true

    await store.write({ value: 'saved' }).catch(() => {
      writeSucceeded = false
    })

    expect.soft(writeSucceeded).toBe(true)
    expect.soft(await readFile(occupiedPath).catch(() => undefined)).toEqual(occupiedBytes)
    expect.soft(await readFile(filePath, 'utf8').catch(() => undefined)).toBe(
      '{\n  "value": "saved"\n}\n',
    )
    expect.soft(await readFile(freshPath).catch(() => undefined)).toBeUndefined()
    expect(await readdir(root)).toEqual([
      'store.json',
      `store.json.tmp-${process.pid}-occupied-temp`,
    ])
  })

  it('rejects after bounded temporary collisions without deleting any existing file', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    const activeBytes = Buffer.from('{\n  "value": "original"\n}\n', 'utf8')
    const occupiedIds = Array.from({ length: 100 }, (_, index) => `occupied-${index}`)
    const occupiedFiles = occupiedIds.map((id) => ({
      bytes: Buffer.from(`occupied temporary ${id}`, 'utf8'),
      path: `${filePath}.tmp-${process.pid}-${id}`,
    }))
    await writeFile(filePath, activeBytes)
    await Promise.all(occupiedFiles.map(({ bytes, path }) => writeFile(path, bytes)))
    const remainingIds = [...occupiedIds]
    const store = createStore(
      filePath,
      Date.now,
      () => remainingIds.shift() ?? 'unexpected-extra-attempt',
    )

    const error = await store.write({ value: 'replacement' }).then(
      () => undefined,
      (reason: unknown) => reason,
    )

    expect.soft(error).toEqual(
      new Error('Could not create temporary JSON file after 100 attempts'),
    )
    expect.soft(await readFile(filePath)).toEqual(activeBytes)
    const preservedBytes = await Promise.all(
      occupiedFiles.map(({ path }) => readFile(path).catch(() => undefined)),
    )
    expect(preservedBytes).toEqual(occupiedFiles.map(({ bytes }) => bytes))
  })

  it('serializes concurrent writes so the last invoked write wins', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    const store = createStore(filePath)
    const writes = Array.from({ length: 12 }, (_, index) =>
      store.write({ value: `${index}-${'x'.repeat((12 - index) * 64_000)}` }),
    )

    await Promise.all(writes)

    expect((await store.read()).value).toBe(`11-${'x'.repeat(64_000)}`)
    expect(await readdir(root)).toEqual(['store.json'])
  })

  it('serializes concurrent recovering reads into one collision-safe backup', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    const corruptBytes = Buffer.from('{"value":"unterminated', 'utf8')
    await writeFile(filePath, corruptBytes)
    const store = createStore(
      filePath,
      () => 1_725_000_000_010,
      () => 'concurrent-read',
    )

    const reads = Array.from({ length: 24 }, () => store.read())

    await expect(Promise.all(reads)).resolves.toEqual(
      Array.from({ length: 24 }, () => ({ value: 'default' })),
    )
    expect(await readdir(root)).toEqual([
      'store.json.corrupt-1725000000010-concurrent-read',
    ])
    expect(
      await readFile(`${filePath}.corrupt-1725000000010-concurrent-read`),
    ).toEqual(corruptBytes)
  })

  it('completes corrupt recovery before a subsequently invoked write', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    const corruptBytes = Buffer.concat([
      Buffer.from('{"value":"', 'utf8'),
      Buffer.alloc(32 * 1024 * 1024, 0x78),
    ])
    await writeFile(filePath, corruptBytes)
    const store = createStore(
      filePath,
      () => 1_725_000_000_011,
      () => 'read-before-write',
    )

    const recovery = store.read()
    const write = store.write({ value: 'queued-after-recovery' })

    await expect(recovery).resolves.toEqual({ value: 'default' })
    await expect(write).resolves.toBeUndefined()
    await expect(store.read()).resolves.toEqual({ value: 'queued-after-recovery' })
    const recoveredBytes = await readFile(
      `${filePath}.corrupt-1725000000011-read-before-write`,
    )
    expect(recoveredBytes.equals(corruptBytes)).toBe(true)
  })

  it('makes a recovering read observe a previously invoked queued write', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    await writeFile(filePath, '{"value":', 'utf8')
    const store = createStore(
      filePath,
      () => 1_725_000_000_012,
      () => 'write-before-read',
    )

    const write = store.write({ value: 'queued-before-read' })
    const read = store.read()

    await expect(write).resolves.toBeUndefined()
    await expect(read).resolves.toEqual({ value: 'queued-before-read' })
    expect(await readdir(root)).toEqual(['store.json'])
  })

  it('preserves an occupied backup candidate and retries with a new id', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    const corruptBytes = Buffer.from('{"value":', 'utf8')
    const preservedBytes = Buffer.from('preserved backup bytes', 'utf8')
    const firstCandidate = `${filePath}.corrupt-1725000000013-first-id`
    const secondCandidate = `${filePath}.corrupt-1725000000013-second-id`
    await writeFile(filePath, corruptBytes)
    await writeFile(firstCandidate, preservedBytes)
    const ids = ['first-id', 'second-id']
    const store = createStore(
      filePath,
      () => 1_725_000_000_013,
      () => ids.shift() ?? 'unexpected-id',
    )

    await expect(store.read()).resolves.toEqual({ value: 'default' })

    expect(await readFile(firstCandidate)).toEqual(preservedBytes)
    expect(await readFile(secondCandidate)).toEqual(corruptBytes)
    expect(await readdir(root)).toEqual([
      'store.json.corrupt-1725000000013-first-id',
      'store.json.corrupt-1725000000013-second-id',
    ])
  })

  it(
    'preserves an occupied broken-symlink backup candidate and retries with a new id',
    async ({ skip }) => {
      const root = await createRoot()
      const filePath = join(root, 'store.json')
      const corruptBytes = Buffer.from('{"value":', 'utf8')
      const firstCandidate = `${filePath}.corrupt-1725000000015-broken-link`
      const secondCandidate = `${filePath}.corrupt-1725000000015-fresh-backup`
      const missingTarget = 'missing-backup-target'
      // A dangling symbolic link occupying a backup candidate is a POSIX scenario and is asserted
      // there. Windows cannot show it either way: creating a symbolic link needs a privilege an
      // ordinary account does not hold (EPERM), and where it is held — the CI runner, which runs
      // elevated — CopyFileEx follows the dangling link and creates its target instead of failing
      // with EEXIST, so the retry this test is about never happens. The guarantee the store makes on
      // Windows is covered by the occupied-plain-file and timestamp-only cases above.
      if (process.platform === 'win32') {
        skip('Windows cannot present a dangling symbolic link as an occupied backup candidate')
      }
      await writeFile(filePath, corruptBytes)
      await symlink(missingTarget, firstCandidate)
      const ids = ['broken-link', 'fresh-backup']
      const store = createStore(
        filePath,
        () => 1_725_000_000_015,
        () => ids.shift() ?? 'unexpected-id',
      )

      await expect(store.read()).resolves.toEqual({ value: 'default' })

      expect(await readlink(firstCandidate)).toBe(missingTarget)
      expect(await readFile(secondCandidate)).toEqual(corruptBytes)
      expect(await readdir(root)).toEqual([
        'store.json.corrupt-1725000000015-broken-link',
        'store.json.corrupt-1725000000015-fresh-backup',
      ])
    },
  )

  it('never replaces a pre-existing timestamp-only corrupt backup', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    const corruptBytes = Buffer.from('{"value":', 'utf8')
    const preservedBytes = Buffer.from('older preserved bytes', 'utf8')
    const occupiedPath = `${filePath}.corrupt-1725000000014`
    await writeFile(filePath, corruptBytes)
    await writeFile(occupiedPath, preservedBytes)
    const store = createStore(
      filePath,
      () => 1_725_000_000_014,
      () => 'new-backup-id',
    )

    await expect(store.read()).resolves.toEqual({ value: 'default' })

    expect(await readFile(occupiedPath)).toEqual(preservedBytes)
    expect(await readFile(`${occupiedPath}-new-backup-id`)).toEqual(corruptBytes)
  })

  it('cleans its temporary sibling when replacement fails', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    await mkdir(filePath)
    const store = createStore(filePath)

    await expect(store.write({ value: 'cannot-replace-directory' })).rejects.toBeDefined()

    expect(await readdir(root)).toEqual(['store.json'])
    expect((await stat(filePath)).isDirectory()).toBe(true)
  })

  it('continues the operation queue after a rejected write and leaves no temporary files', async () => {
    const root = await createRoot()
    const filePath = join(root, 'store.json')
    await mkdir(filePath)
    const store = createStore(filePath)

    await expect(store.write({ value: 'blocked' })).rejects.toBeDefined()
    await rm(filePath, { recursive: true })
    await expect(store.write({ value: 'recovered' })).resolves.toBeUndefined()

    await expect(store.read()).resolves.toEqual({ value: 'recovered' })
    expect(await readdir(root)).toEqual(['store.json'])
  })

  it('reports whether the destination exists', async () => {
    const filePath = join(await createRoot(), 'store.json')
    const store = createStore(filePath)

    expect(await store.exists()).toBe(false)
    await store.write({ value: 'saved' })
    expect(await store.exists()).toBe(true)
  })

  it('writes a value as it was when write was called, so a caller need not copy it', async () => {
    const filePath = join(await createRoot(), 'store.json')
    const store = createStore(filePath)
    const value = { value: 'as called' }

    const written = store.write(value)
    value.value = 'changed afterwards'
    await written

    await expect(store.read()).resolves.toEqual({ value: 'as called' })
  })

  it('writes compact JSON when asked, which reads back the same', async () => {
    const filePath = join(await createRoot(), 'store.json')
    const store = AtomicJsonStore.compact(filePath, (input) => exampleSchema.parse(input), () => ({ value: 'default' }))

    await store.write({ value: 'compact' })

    expect(await readFile(filePath, 'utf8')).toBe('{"value":"compact"}\n')
    await expect(store.read()).resolves.toEqual({ value: 'compact' })
  })

  it('writes text already serialized as it is, in order with other writes', async () => {
    const filePath = join(await createRoot(), 'store.json')
    const store = createStore(filePath)

    const first = store.write({ value: 'first' })
    const second = store.writeSerialized(JSON.stringify({ value: 'second' }))
    await Promise.all([first, second])

    expect(await readFile(filePath, 'utf8')).toBe('{"value":"second"}\n')
  })

  it('writes JSON handed over already encoded, in pieces, as the text those pieces spell', async () => {
    const filePath = join(await createRoot(), 'store.json')
    const store = AtomicJsonStore.compact(filePath, (input) => exampleSchema.parse(input), () => ({ value: 'default' }))

    await store.writeSerialized([Buffer.from('{"value":'), Buffer.from('"pièce"'), Buffer.from('}')])

    expect(await readFile(filePath, 'utf8')).toBe('{"value":"pièce"}\n')
    await expect(store.read()).resolves.toEqual({ value: 'pièce' })
  })

  it('shares one queued latest write among calls made before it starts, reading the value as it starts', async () => {
    const filePath = join(await createRoot(), 'store.json')
    const store = createStore(filePath)
    let current = 'one'
    const reads: string[] = []
    const latest = (): Example => { reads.push(current); return { value: current } }

    // A write in flight holds the queue, so the next latest write waits behind it.
    const running = store.write({ value: 'running' })
    const first = store.writeLatest(latest)
    current = 'two'
    const second = store.writeLatest(latest)
    current = 'three'
    expect(second).toBe(first)
    await Promise.all([running, first])

    expect(reads).toEqual(['three'])
    await expect(store.read()).resolves.toEqual({ value: 'three' })
  })

  it('uses the newest supplier when distinct callbacks share a queued latest write', async () => {
    const filePath = join(await createRoot(), 'store.json')
    const store = createStore(filePath)
    const reads: string[] = []
    const running = store.write({ value: 'running' })
    const first = store.writeLatest(() => { reads.push('first'); return { value: 'first' } })
    const second = store.writeLatest(() => { reads.push('second'); return { value: 'second' } })
    const newest = store.writeLatest(() => { reads.push('newest'); return { value: 'newest' } })

    expect(second).toBe(first)
    expect(newest).toBe(first)
    await Promise.all([running, first])

    expect(reads).toEqual(['newest'])
    await expect(store.read()).resolves.toEqual({ value: 'newest' })
  })

  it('queues one more latest write for a call made while one is running, so no call is left unsaved', async () => {
    const filePath = join(await createRoot(), 'store.json')
    const store = createStore(filePath)
    let current = 'one'
    const reads: string[] = []
    const latest = (): Example => { reads.push(current); return { value: current } }
    const first = store.writeLatest(latest)
    // The first latest write has read its value and is writing it.
    while (reads.length === 0) await new Promise(done => setImmediate(done))
    current = 'two'
    const second = store.writeLatest(latest)

    expect(second).not.toBe(first)
    await Promise.all([first, second])
    expect(reads).toEqual(['one', 'two'])
    await expect(store.read()).resolves.toEqual({ value: 'two' })
  })

  it.each(['write', 'writeSerialized'] as const)('keeps latest suppliers ordered around an explicit %s', async method => {
    const filePath = join(await createRoot(), 'store.json')
    const store = createStore(filePath)
    const first = store.writeLatest(() => ({ value: 'first' }))
    const before = store.read()
    const plain = method === 'write' ? store.write({ value: 'plain' }) : store.writeSerialized('{"value":"plain"}')
    const after = store.read()
    const last = store.writeLatest(() => ({ value: 'last' }))

    expect(last).not.toBe(first)
    await expect(before).resolves.toEqual({ value: 'first' })
    // Starting the first batch must not clear the batch queued after the explicit write.
    const newest = store.writeLatest(() => ({ value: 'newest' }))
    expect(newest).toBe(last)
    await Promise.all([first, plain, last])
    await expect(after).resolves.toEqual({ value: 'plain' })
    await expect(store.read()).resolves.toEqual({ value: 'newest' })
  })

  it('orders removeFiles between queued writeLatest batches so a later writeLatest survives', async () => {
    const filePath = join(await createRoot(), 'store.json')
    const store = createStore(filePath)
    const before = store.writeLatest(() => ({ value: 'before-removal' }))
    const removal = store.removeFiles()
    const after = store.writeLatest(() => ({ value: 'after-removal' }))

    expect(after).not.toBe(before)
    await Promise.all([before, removal, after])
    await expect(store.read()).resolves.toEqual({ value: 'after-removal' })
  })

  it('removes the store file and dot-prefixed siblings, rethrows non-ENOENT errors, and resets setAside', async () => {
    const root = await createRoot()
    await expect(removeMatchingFiles(join(root, 'never-created'), () => true)).resolves.toBeUndefined()

    const notADir = join(root, 'regular-file')
    await writeFile(notADir, 'x')
    await expect(removeMatchingFiles(notADir, () => true)).rejects.toThrow()

    const filePath = join(root, 'threads.json')
    await writeFile(filePath, JSON.stringify({ a: { value: 'kept' }, b: { value: 7 } }))
    await writeFile(join(root, 'threads.json.tmp-1'), 'partial')
    await writeFile(join(root, 'threads.json.corrupt-1'), 'broken')
    await writeFile(join(root, 'threads.json2'), 'keep-prefix-sibling')
    await writeFile(join(root, 'other.json'), 'keep-other')
    let id = 0
    const store = new AtomicJsonStore(filePath, parseEntries(exampleSchema), () => ({}), () => 1000, () => `aside-${++id}`)

    await store.read()
    expect((await readdir(root)).sort()).toEqual([
      'other.json', 'regular-file', 'threads.json', 'threads.json.corrupt-1', 'threads.json.tmp-1', 'threads.json.unreadable-1000-aside-1', 'threads.json2',
    ])

    const pendingWrite = store.write({ a: { value: 'written' } })
    const removal = store.removeFiles()
    await Promise.all([pendingWrite, removal])
    expect((await readdir(root)).sort()).toEqual(['other.json', 'regular-file', 'threads.json2'])

    await writeFile(filePath, JSON.stringify({ a: { value: 'kept' }, b: { value: 7 } }))
    await store.read()
    const afterReload = (await readdir(root)).sort()
    expect(afterReload.some(name => /^threads\.json\.unreadable-1000-aside-\d+$/u.test(name))).toBe(true)
  })
})

describe('parseEntries', () => {
  // On a remote host the Rust host program writes the same provider stores (ADR-0214); one record Node refused used to
  // set every other thread in the file aside.
  const entries = parseEntries(exampleSchema)

  it('reads each entry on its own, so one it cannot read costs only itself', async () => {
    const root = await createRoot()
    const filePath = join(root, 'threads.json')
    await writeFile(filePath, JSON.stringify({ a: { value: 'kept' }, b: { value: 7 }, c: { value: 'also kept' } }))
    const store = new AtomicJsonStore(filePath, entries, () => ({}), () => 1000, () => 'aside')

    await expect(store.read()).resolves.toEqual({ a: { value: 'kept' }, c: { value: 'also kept' } })
    expect((await readdir(root)).sort()).toEqual(['threads.json', 'threads.json.unreadable-1000-aside'])
    expect(JSON.parse(await readFile(join(root, 'threads.json.unreadable-1000-aside'), 'utf8'))).toEqual({ b: { value: 7 } })
  })

  it('sets an unreadable entry aside once, however often the store is read before it is saved', async () => {
    const root = await createRoot()
    const filePath = join(root, 'threads.json')
    await writeFile(filePath, JSON.stringify({ a: { value: 'kept' }, b: { value: 7 } }))
    let id = 0
    const store = new AtomicJsonStore(filePath, entries, () => ({}), () => 1000, () => `aside-${++id}`)

    await store.read()
    await store.read()
    await store.peek()
    expect((await readdir(root)).sort()).toEqual(['threads.json', 'threads.json.unreadable-1000-aside-1'])
  })

  it('leaves the file as it was when it only peeks', async () => {
    const root = await createRoot()
    const filePath = join(root, 'threads.json')
    await writeFile(filePath, JSON.stringify({ b: { value: 7 } }))
    const store = new AtomicJsonStore(filePath, entries, () => ({}))

    await expect(store.peek()).resolves.toEqual({})
    expect(await readdir(root)).toEqual(['threads.json'])
  })

  it('still finds a store that is not an object unreadable as a whole', async () => {
    const root = await createRoot()
    const filePath = join(root, 'threads.json')
    await writeFile(filePath, '[]')
    const store = new AtomicJsonStore(filePath, entries, () => ({}), () => 1000, () => 'corrupt')

    await expect(store.read()).resolves.toEqual({})
    expect(await readdir(root)).toEqual(['threads.json.corrupt-1000-corrupt'])
  })
})
