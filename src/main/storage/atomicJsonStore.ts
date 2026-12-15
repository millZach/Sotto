import { randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { access, copyFile, mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { retryWindowsFileOperation } from './windowsFileRetry'

const MAX_CORRUPT_BACKUP_ATTEMPTS = 100
const MAX_TEMPORARY_FILE_ATTEMPTS = 100
const NEWLINE = Buffer.from('\n')

export function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code
}

/**
 * Removes every file in `directory` matching `match`, retrying transient Windows locks. Only a missing folder or
 * already-gone file (`ENOENT`) is ignored; any other failure propagates so privacy cleanup can report and retry it.
 */
export async function removeMatchingFiles(directory: string, match: (name: string) => boolean): Promise<void> {
  const names = await readdir(directory).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT')) return [] as string[]
    throw error
  })
  await Promise.all(names.filter(match).map(name => retryWindowsFileOperation(() => unlink(join(directory, name))).catch((error: unknown) => {
    if (!hasErrorCode(error, 'ENOENT')) throw error
  })))
}

type ReadResult<T> =
  | { status: 'valid'; value: T; raw: string }
  | { status: 'missing' }
  | { status: 'invalid' }

export type AtomicJsonReadResult<T> =
  | { readonly status: 'valid'; readonly value: T; readonly raw: string }
  | { readonly status: 'missing'; readonly value: T }
  | { readonly status: 'recovered'; readonly value: T }

export interface AtomicJsonRecoveryEvent {
  readonly kind: 'corrupt-json-recovered'
}

/** Where `parseEntries` leaves the entries it could not read, for the store to set aside. */
const UNREADABLE_ENTRIES = Symbol('unreadable entries')
type EntrySchema<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } }

/**
 * Reads a store of records keyed by ID one entry at a time, so an entry this build cannot read costs only itself
 * rather than the whole file. A store reading with this sets each entry it could not read aside in
 * `<file>.unreadable-<time>-<id>` before anything is written over it. Input that is not an object is still
 * unreadable as a whole.
 */
export function parseEntries<T>(entry: EntrySchema<T>): (input: unknown) => Record<string, T> {
  return input => {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('The store is not a JSON object')
    const readable: Record<string, T> = {}
    const unreadable: Record<string, unknown> = {}
    for (const [id, value] of Object.entries(input)) {
      const parsed = id === '__proto__' ? { success: false as const } : entry.safeParse(value)
      if (parsed.success) readable[id] = parsed.data
      else unreadable[id] = value
    }
    Object.defineProperty(readable, UNREADABLE_ENTRIES, { value: unreadable, enumerable: false })
    return readable
  }
}

/** The entries `parseEntries` could not read in what it returned, which a caller that keeps one anyway deletes from. */
export function unreadableEntries(parsed: object): Record<string, unknown> | undefined {
  return (parsed as { [UNREADABLE_ENTRIES]?: Record<string, unknown> })[UNREADABLE_ENTRIES]
}

/**
 * How a store lays its JSON out. `pretty` indents it for a person reading the file; `compact` is for the large
 * stores rewritten around a send and while a reply streams, where indentation only adds bytes to serialize and
 * write. Every reader parses either.
 */
export type AtomicJsonFormat = 'pretty' | 'compact'

export class AtomicJsonStore<T> {
  private operationTail: Promise<void> = Promise.resolve()
  /** The `writeLatest` write that is queued and has not started yet, which later calls share. */
  private queuedLatest: { latest: () => T; promise: Promise<void> } | undefined
  /** Each unreadable entry this store has set aside already, as its ID and JSON, so a read again does not repeat it. */
  private readonly setAside = new Set<string>()

  constructor(
    private readonly filePath: string,
    private readonly parse: (input: unknown) => T,
    private readonly createDefault: () => T,
    private readonly now: () => number = Date.now,
    private readonly createId: () => string = randomUUID,
    private readonly onRecovery?: (event: AtomicJsonRecoveryEvent) => void,
    private readonly format: AtomicJsonFormat = 'pretty',
  ) {}

  /** A store written as compact JSON, for the large stores rewritten around a send and while a reply streams. */
  static compact<T>(filePath: string, parse: (input: unknown) => T, createDefault: () => T): AtomicJsonStore<T> {
    return new AtomicJsonStore(filePath, parse, createDefault, undefined, undefined, undefined, 'compact')
  }

  read(): Promise<T> {
    return this.enqueueOperation(async () => (await this.readInternalWithRaw(true)).value)
  }

  readWithRaw(): Promise<AtomicJsonReadResult<T>> {
    return this.enqueueOperation(() => this.readInternalWithRaw(true))
  }

  peek(): Promise<T> {
    return this.enqueueOperation(async () => (await this.readInternalWithRaw(false)).value)
  }

  /** Removes this store's file and any sibling recovery or temporary files (`<file>.*`), ignoring `ENOENT`. */
  removeFiles(): Promise<void> {
    this.queuedLatest = undefined
    const file = basename(this.filePath)
    return this.enqueueOperation(async () => {
      await removeMatchingFiles(dirname(this.filePath), name => name === file || name.startsWith(`${file}.`))
      this.setAside.clear()
    })
  }

  /**
   * Writes `value` as it is now: it is serialized before this returns, so the caller may change it at once
   * and need not hand over a copy. A caller of a compact store that already has `JSON.stringify(value)`, to
   * compare states, passes it as `compact` so the state is not serialized twice.
   */
  write(value: T, compact?: string): Promise<void> {
    let serialized: string
    try { serialized = compact !== undefined && this.format === 'compact' ? compact : this.serialize(value) } catch (error) { return Promise.reject(error) }
    return this.writeSerialized(serialized)
  }

  /**
   * Writes JSON the caller already serialized from a `T`, as it is. A caller that compares serialized states to
   * decide whether to write at all hands that same text here rather than serializing it twice.
   *
   * The JSON may also come already encoded as UTF-8, in pieces: the file then holds the pieces one after another. A
   * caller that rewrites a large store whole keeps the encoded text of the parts that did not change and hands those
   * over again, so its thread encodes only what changed and the bytes go to the disk off that thread (#1451). The
   * pieces must not change until the returned promise settles.
   */
  writeSerialized(serialized: string | readonly Uint8Array[]): Promise<void> {
    // A `writeLatest` call after this one must not share a write queued in front of it, or the file would end here.
    this.queuedLatest = undefined
    return this.enqueueOperation(() => this.writeImmediately(serialized))
  }

  /**
   * Writes whatever the newest `latest` returns when the write starts, sharing one write among every call made before it
   * does. A call made while a write is running queues one more, so the file always ends at a state no older than
   * the newest call, and a burst of calls costs at most the write in flight and one more. A `write` or
   * `writeSerialized` in between ends the sharing, so a later call queues behind it rather than in front.
   */
  writeLatest(latest: () => T): Promise<void> {
    if (this.queuedLatest) {
      this.queuedLatest.latest = latest
      return this.queuedLatest.promise
    }
    const queued = { latest, promise: this.enqueueOperation((): Promise<void> => {
      if (this.queuedLatest === queued) this.queuedLatest = undefined
      return this.writeImmediately(this.serialize(queued.latest()))
    }) }
    this.queuedLatest = queued
    return queued.promise
  }

  exists(): Promise<boolean> {
    return this.enqueueOperation(() => this.pathExists(this.filePath))
  }

  private async readInternalWithRaw(recover: boolean): Promise<AtomicJsonReadResult<T>> {
    const result = await this.readValue()

    if (result.status === 'valid') {
      if (recover) await this.setAsideUnreadableEntries(result.value)
      return { status: 'valid', value: result.value, raw: result.raw }
    }
    if (result.status === 'invalid' && recover) {
      await this.backUpCorruptFile()
      try {
        this.onRecovery?.({ kind: 'corrupt-json-recovered' })
      } catch {
        // A presentation-only notice cannot make durable recovery fail.
      }
      return { status: 'recovered', value: this.createDefault() }
    }

    return { status: 'missing', value: this.createDefault() }
  }

  private async readValue(): Promise<ReadResult<T>> {
    let contents: string

    try {
      contents = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) {
        return { status: 'missing' }
      }

      throw error
    }

    try {
      return { status: 'valid', value: this.parse(JSON.parse(contents) as unknown), raw: contents }
    } catch {
      return { status: 'invalid' }
    }
  }

  /** Formats a value using this store's layout, without the trailing newline `writeImmediately` appends. */
  serialize(value: T): string {
    return this.format === 'compact' ? JSON.stringify(value) : JSON.stringify(value, null, 2)
  }

  /** Whether on-disk text already matches what `writeSerialized(serialized)` would write. */
  matchesFileContents(raw: string, serialized: string): boolean {
    return raw === `${serialized}\n`
  }

  private async writeImmediately(serialized: string | readonly Uint8Array[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true })

    let temporaryPath: string | undefined
    let handle: Awaited<ReturnType<typeof open>> | undefined

    try {
      const temporaryFile = await this.openUniqueTemporaryFile()
      temporaryPath = temporaryFile.path
      handle = temporaryFile.handle
      if (typeof serialized === 'string') await handle.writeFile(`${serialized}\n`, 'utf8')
      else {
        const chunks = [...serialized, NEWLINE]
        const length = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
        const { bytesWritten } = await handle.writev(chunks)
        if (bytesWritten !== length) throw new Error('The JSON file was written short')
      }
      await handle.sync()
      await handle.close()
      handle = undefined
      await this.replaceFile(temporaryPath)
      temporaryPath = undefined
    } catch (error) {
      if (handle !== undefined) {
        await handle.close().catch(() => undefined)
      }
      if (temporaryPath !== undefined) {
        await unlink(temporaryPath).catch(() => undefined)
      }
      throw error
    }
  }

  private async replaceFile(temporaryPath: string): Promise<void> {
    // Retry only the atomic rename of the already-synced file, never unlink
    // the destination. Permanent Windows denial fails after 310 ms of backoff.
    await retryWindowsFileOperation(() => rename(temporaryPath, this.filePath))
  }

  private async openUniqueTemporaryFile(): Promise<{
    path: string
    handle: Awaited<ReturnType<typeof open>>
  }> {
    for (let attempt = 0; attempt < MAX_TEMPORARY_FILE_ATTEMPTS; attempt += 1) {
      const temporaryPath = `${this.filePath}.tmp-${process.pid}-${this.createId()}`

      try {
        return {
          path: temporaryPath,
          handle: await open(temporaryPath, 'wx', 0o600),
        }
      } catch (error) {
        if (hasErrorCode(error, 'EEXIST')) {
          continue
        }

        throw error
      }
    }

    throw new Error(
      `Could not create temporary JSON file after ${MAX_TEMPORARY_FILE_ATTEMPTS} attempts`,
    )
  }

  private async backUpCorruptFile(): Promise<void> {
    const timestamp = this.now()

    for (let attempt = 0; attempt < MAX_CORRUPT_BACKUP_ATTEMPTS; attempt += 1) {
      const backupPath = `${this.filePath}.corrupt-${timestamp}-${this.createId()}`

      try {
        await copyFile(this.filePath, backupPath, fsConstants.COPYFILE_EXCL)
      } catch (error) {
        if (hasErrorCode(error, 'EEXIST')) {
          if (await this.corruptSourceStillExists()) {
            continue
          }
          return
        }
        if (hasErrorCode(error, 'ENOENT')) {
          if (await this.corruptSourceStillExists()) {
            continue
          }
          return
        }

        throw error
      }

      try {
        await unlink(this.filePath)
      } catch (error) {
        if (hasErrorCode(error, 'ENOENT')) {
          if (await this.corruptSourceStillExists()) {
            continue
          }
          return
        }

        throw error
      }

      return
    }

    throw new Error(
      `Could not preserve corrupt JSON after ${MAX_CORRUPT_BACKUP_ATTEMPTS} backup attempts`,
    )
  }

  /** Copies the entries `parseEntries` could not read into a file of their own, once each, before a save drops them. */
  private async setAsideUnreadableEntries(value: T): Promise<void> {
    if (value === null || typeof value !== 'object') return
    const unreadable = unreadableEntries(value)
    if (!unreadable) return
    const fresh = Object.entries(unreadable).filter(([id, entry]) => !this.setAside.has(`${id}\n${JSON.stringify(entry)}`))
    if (!fresh.length) return
    const contents = `${JSON.stringify(Object.fromEntries(fresh), null, 2)}\n`
    for (let attempt = 0; ; attempt += 1) {
      try {
        const handle = await open(`${this.filePath}.unreadable-${this.now()}-${this.createId()}`, 'wx', 0o600)
        try { await handle.writeFile(contents, 'utf8'); await handle.sync() } finally { await handle.close() }
        break
      } catch (error) {
        if (!hasErrorCode(error, 'EEXIST') || attempt + 1 >= MAX_CORRUPT_BACKUP_ATTEMPTS) throw error
      }
    }
    for (const [id, entry] of fresh) this.setAside.add(`${id}\n${JSON.stringify(entry)}`)
  }

  private async corruptSourceStillExists(): Promise<boolean> {
    return (await this.readValue()).status === 'invalid'
  }

  private async pathExists(path: string): Promise<boolean> {
    try {
      await access(path)
      return true
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) {
        return false
      }

      throw error
    }
  }

  private enqueueOperation<Result>(operation: () => Promise<Result>): Promise<Result> {
    const queued = this.operationTail.then(operation)
    this.operationTail = queued.then(
      () => undefined,
      () => undefined,
    )
    return queued
  }
}
