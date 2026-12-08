import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { monthOf } from '../plugins/spending'

/** The newest records kept by default. A record is small; this only stops the file growing without end. */
export const ASSET_RECORDS_KEPT = 2_000
/** What forgotten records cost stays in the ledger for two months, which covers any month's count. */
const SPENT_KEPT_MS = 62 * 24 * 60 * 60_000
const fileEnvelopeSchema = z.object({ version: z.literal(1), spent: z.array(z.unknown()).optional() }).passthrough()
const rawArraySchema = z.array(z.unknown())

export interface AssetRecordBase { readonly id: string; readonly threadId: string; readonly accountId: string; readonly askedAt: string }
export interface AssetSpentBase { readonly accountId: string; readonly askedAt: string }
export interface AssetRecordsOptions { readonly historyEnabled: () => boolean; readonly kept?: number; readonly now?: () => Date }
export interface AssetRecordsConfig<Entry extends AssetRecordBase, Spent extends AssetSpentBase> {
  readonly fileName: string
  readonly recordsKey: 'sounds' | 'models'
  readonly recordSchema: z.ZodType<Entry>
  readonly spentSchema: z.ZodType<Spent>
  readonly holdsWords: (record: Entry) => boolean
  readonly stripWords: (record: Entry) => Entry
  readonly spentOf: (records: readonly Entry[]) => Spent[]
  /**
   * When set, a file that does not parse refuses every change with this error rather than starting over, so a corrupt
   * file never counts the month from nothing and is never overwritten (Sol's review).
   */
  readonly unreadableError?: 'sound-records-unreadable'
  /**
   * When true, an update whose write fails stays overlaid in memory and goes out with the next write that succeeds, so
   * a refused sound is not left counted for want of one write (Sol's review; Bug Bot on #2653, L2).
   */
  readonly retainFailedUpdates?: boolean
}

function parseEntries<Entry, Spent>(rawRecords: readonly unknown[], rawSpent: readonly unknown[] | undefined, recordSchema: z.ZodType<Entry>, spentSchema: z.ZodType<Spent>): { readonly records: Entry[]; readonly spent: Spent[]; readonly hadUnreadableRecord: boolean } {
  let hadUnreadableRecord = false
  const records: Entry[] = []
  for (const entry of rawRecords) {
    const parsed = recordSchema.safeParse(entry)
    if (parsed.success) records.push(parsed.data)
    else hadUnreadableRecord = true
  }
  const spent: Spent[] = []
  for (const entry of rawSpent ?? []) {
    const parsed = spentSchema.safeParse(entry)
    if (parsed.success) spent.push(parsed.data)
  }
  return { records, spent, hadUnreadableRecord }
}

/** Reads a version-1 asset records file; skips individual entries this version cannot read and throws a ZodError on a bad envelope. */
export function parseAssetRecordsFile<Entry, Spent>(value: unknown, recordsKey: 'sounds' | 'models', recordSchema: z.ZodType<Entry>, spentSchema: z.ZodType<Spent>): { readonly records: Entry[]; readonly spent: Spent[] } {
  const envelope = fileEnvelopeSchema.parse(value)
  const rawRecords = rawArraySchema.parse(Object.hasOwn(envelope, recordsKey) ? (envelope as Record<string, unknown>)[recordsKey] : undefined)
  const { records, spent } = parseEntries(rawRecords, envelope.spent, recordSchema, spentSchema)
  return { records, spent }
}

/**
 * Shared record file and two-month spending ledger for paid plugin makers (`ModelRecords`, `SoundRecords`). Every
 * change runs whole, one after another; prompt words follow Keep local history; and each write goes to a `.next` copy
 * first with `0o600` permissions so a failed write leaves what was kept as it was. Used by desktop and headless host
 * alike; never imports Electron.
 */
export abstract class AssetRecords<Entry extends AssetRecordBase, Spent extends AssetSpentBase> {
  protected readonly path: string
  protected records: Entry[] | undefined
  /** What forgotten or evicted records cost, read with the records. */
  protected spent: readonly Spent[] = []
  /** Whether the file may still hold words, so turning Keep local history off knows to write it again. */
  protected wordsInFile = false
  /** Changes that could not be written, by record, laid over the records until the next write succeeds. */
  private readonly waiting = new Map<string, (record: Entry) => Entry>()
  private queue: Promise<unknown> = Promise.resolve()

  protected constructor(
    directory: string,
    protected readonly config: AssetRecordsConfig<Entry, Spent>,
    protected readonly options: AssetRecordsOptions,
  ) {
    this.path = join(directory, config.fileName)
  }

  /** Keeps a new record. Rejects when it cannot be written, and then nothing should be sent to the outside service. */
  add(record: Entry): Promise<Entry> {
    return this.inTurn(async () => {
      const kept = this.private(this.config.recordSchema.parse(record))
      const records = await this.load()
      const most = this.options.kept ?? ASSET_RECORDS_KEPT
      const all = [kept, ...records.filter(other => other.id !== kept.id)]
      // The oldest records past the most kept go, and what each cost stays counted, as a forgotten thread's does.
      const dropped = this.config.spentOf(all.slice(most).map(entry => this.current(entry)!))
      await this.write(all.slice(0, most), this.withSpent(dropped), kept.id)
      return kept
    })
  }

  /** Changes one record. Undefined when it is gone, as when its thread was forgotten while it was being made. */
  update(id: string, change: (record: Entry) => Entry): Promise<Entry | undefined> {
    return this.inTurn(async () => {
      const records = await this.load()
      const index = records.findIndex(record => record.id === id)
      if (index < 0) return undefined
      const next = this.private(this.config.recordSchema.parse(change(this.current(records[index]!)!)))
      const all = records.map((record, other) => other === index ? next : record)
      try { await this.write(all, this.spent, id) } catch (error) {
        if (this.config.retainFailedUpdates) {
          const prior = this.waiting.get(id)
          this.waiting.set(id, prior ? record => change(prior(record)) : change)
        }
        throw error
      }
      return next
    })
  }

  /** Keep local history changed: with it off, the words kept with each record are taken out of memory and the file. */
  privacyChanged(): Promise<void> {
    return this.inTurn(async () => {
      if (this.options.historyEnabled()) return
      // Memory first, so the words are gone from what Sotto holds even when the file cannot be written.
      const records = (await this.load()).map(record => this.private(record))
      this.records = records
      if (this.wordsInFile) await this.write(records)
    })
  }

  protected now(): Date { return this.options.now?.() ?? new Date() }
  protected findRecord(id: string): Promise<Entry | undefined> { return this.inTurn(async () => this.current((await this.load()).find(record => record.id === id))) }
  protected listRecords(): Promise<readonly Entry[]> { return this.inTurn(async () => (await this.load()).map(record => this.current(record)!)) }

  protected forgetThreadRecords(threadIds: readonly string[]): Promise<readonly string[]> {
    const gone = new Set(threadIds)
    return this.inTurn(async () => {
      const records = await this.load()
      const kept = records.filter(record => !gone.has(record.threadId))
      if (kept.length === records.length) return []
      const removed = records.filter(record => gone.has(record.threadId))
      const dropped = this.config.spentOf(removed.map(entry => this.current(entry)!))
      await this.write(kept, this.withSpent(dropped))
      return removed.map(record => record.id)
    })
  }

  protected removeRecord(id: string, may: (record: Entry) => boolean): Promise<boolean> {
    return this.inTurn(async () => {
      const records = await this.load()
      const record = records.find(entry => entry.id === id)
      if (!record) return false
      const live = this.current(record)!
      if (!may(live)) return false
      await this.write(records.filter(entry => entry.id !== id), this.withSpent(this.config.spentOf([live])))
      return true
    })
  }

  protected monthTotal(now: Date, recordCost: (record: Entry) => number, spentCost: (entry: Spent) => number): Promise<ReadonlyMap<string, number>> {
    return this.inTurn(async () => {
      const records = await this.load()
      const month = monthOf(now)
      const totals = new Map<string, number>()
      const tally = (accountId: string, askedAt: string, amount: number): void => {
        if (amount <= 0 || monthOf(new Date(askedAt)) !== month) return
        totals.set(accountId, (totals.get(accountId) ?? 0) + amount)
      }
      for (const record of records) { const current = this.current(record)!; tally(current.accountId, current.askedAt, recordCost(current)) }
      for (const entry of this.spent) tally(entry.accountId, entry.askedAt, spentCost(entry))
      return totals
    })
  }

  /**
   * A record as it stands, with any change that could not yet be written laid over it: a sound saved while its
   * record's write failed reads as made, so its line shows Play and a read again agrees (Bug Bot on #2653, L2).
   */
  protected current(record: Entry | undefined): Entry | undefined {
    const change = record ? this.waiting.get(record.id) : undefined
    return record && change ? this.private(this.config.recordSchema.parse(change(record))) : record
  }

  protected private(record: Entry): Entry { return this.options.historyEnabled() || !this.config.holdsWords(record) ? record : this.config.stripWords(record) }

  protected inTurn<Result>(change: () => Promise<Result>): Promise<Result> {
    const run = this.queue.catch(() => undefined).then(change)
    this.queue = run
    return run
  }

  protected async load(): Promise<Entry[]> {
    if (this.records) return this.records
    let text: string
    try { text = await readFile(this.path, 'utf8') } catch (error) {
      // No file yet: no records. One that is there and could not be read now fails this change and is read again by
      // the next, so it is never written over with nothing.
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') { this.records = []; return this.records }
      throw error
    }
    let envelope: z.infer<typeof fileEnvelopeSchema> | undefined
    let rawRecords: unknown[] | undefined
    try {
      const parsed = fileEnvelopeSchema.safeParse(JSON.parse(text))
      if (parsed.success && Object.hasOwn(parsed.data, this.config.recordsKey)) {
        const candidate = (parsed.data as Record<string, unknown>)[this.config.recordsKey]
        if (Array.isArray(candidate)) { envelope = parsed.data; rawRecords = candidate }
      }
    } catch { envelope = undefined }
    if (!envelope || !rawRecords) {
      if (this.config.unreadableError !== undefined) throw new Error(this.config.unreadableError)
      // A file that does not parse starts over, and may still hold words, so it counts as holding them.
      this.wordsInFile = true; this.records = []; return this.records
    }
    const { records: raw, spent, hadUnreadableRecord } = parseEntries(rawRecords, envelope.spent, this.config.recordSchema, this.config.spentSchema)
    if (hadUnreadableRecord || raw.some(this.config.holdsWords)) this.wordsInFile = true
    const records = raw.map(record => this.private(record))
    this.spent = spent; this.records = records
    return records
  }

  /**
   * Writes the record whole and only then takes it as kept, so a failed write leaves what was kept as it was. What
   * forgotten records cost is kept for two months, which covers any month's count.
   */
  protected async write(given: Entry[], spent: readonly Spent[] = this.spent, skipWaitingId?: string): Promise<void> {
    // Changes that could not be written before go with this one.
    const records = this.waiting.size === 0 ? given : given.map(record => record.id === skipWaitingId ? record : this.current(record)!)
    const since = this.now().getTime() - SPENT_KEPT_MS
    const keptSpent = spent.filter(entry => Date.parse(entry.askedAt) >= since)
    const next = `${this.path}.next`
    await mkdir(dirname(this.path), { recursive: true })
    try {
      await writeFile(next, JSON.stringify({ version: 1, [this.config.recordsKey]: records, ...(keptSpent.length > 0 ? { spent: keptSpent } : {}) }), { mode: 0o600 })
      await rename(next, this.path)
    } catch (error) {
      await rm(next, { force: true })
      throw error
    }
    this.records = records; this.spent = keptSpent; this.waiting.clear()
    this.wordsInFile = records.some(this.config.holdsWords)
  }

  private withSpent(dropped: readonly Spent[]): readonly Spent[] {
    return dropped.length > 0 ? [...this.spent, ...dropped] : this.spent
  }
}
