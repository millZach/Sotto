import { z } from 'zod'
import { SOUND_FAILURES, SOUND_KINDS, SOUND_STATES, SPEECH_CHARACTERS_MAX, type SoundFailure } from '../../../shared/sounds'
import { ASSET_RECORDS_KEPT, AssetRecords, parseAssetRecordsFile, type AssetRecordsConfig, type AssetRecordsOptions } from '../assetRecords'

/**
 * What became of a sound. `making` while ElevenLabs makes it and Sotto saves it, `made` with its MP3 in the thread's
 * folder, `failed` when ElevenLabs or the folder would not have it.
 */
export { SOUND_STATES }
/**
 * Why a sound was not made, in one word: ElevenLabs' own (`refused`, `no-credits`, `rejected`, `busy`, `unreachable`,
 * `unreadable`), the save's (`folder`, `too-large`, and `unreachable` again for an answer that stopped), the account
 * gone (`no-account`) or its key unreadable (`locked`), or `stopped` when Sotto stopped while it was being made and
 * cannot tell whether ElevenLabs charged for it.
 */
export { SOUND_FAILURES, type SoundFailure }

/** The newest records kept. A record is small; this only stops the file growing without end. */
export const SOUND_RECORDS_KEPT = ASSET_RECORDS_KEPT

const at = z.iso.datetime()
/** A cost in US dollars, as `soundCost` gives it. */
const dollars = z.number().nonnegative().max(1_000)
const recordSchema = z.object({
  id: z.string().min(1).max(100),
  threadId: z.string().min(1).max(500),
  accountId: z.string().min(1).max(200),
  kind: z.enum(SOUND_KINDS),
  name: z.string().min(1).max(200),
  /** The words sent, kept only while Keep local history is on. */
  words: z.string().max(SPEECH_CHARACTERS_MAX).optional(),
  /** The voice speech was spoken in, by its name in the account. */
  voice: z.string().min(1).max(200).optional(),
  seconds: z.number().positive().max(1_000).optional(),
  /**
   * The real folder inside the thread's folder the MP3 goes into, and its name there once it is saved. The record holds
   * no working folder: the MP3 is read back only from inside the thread's working folder as it is now.
   */
  folder: z.string().min(1),
  fileName: z.string().min(1).max(200).optional(),
  bytes: z.number().int().nonnegative().optional(),
  /** What it cost at ElevenLabs' published prices: its estimate while it is made and once made, nothing once failed. */
  cost: dollars,
  askedAt: at,
  state: z.enum(SOUND_STATES),
  failure: z.enum(SOUND_FAILURES).optional(),
}).strict()
/**
 * What a forgotten thread's sound cost, kept so forgetting a thread never lowers the month's count: the account, when
 * it was asked for and the cost, and nothing else, as a 3D model's forgotten cost is. Kept for two months at most.
 */
const spentSchema = z.object({
  accountId: z.string().min(1).max(200), askedAt: at, cost: dollars.positive(),
  /** A sound still being made when its record went keeps its ID, so a refusal that comes after can take its cost back. */
  id: z.string().min(1).max(100).optional(),
}).strict()
type Spent = z.infer<typeof spentSchema>

export type SoundRecord = z.infer<typeof recordSchema>
/** Reads `sounds.json`: every record and forgotten cost this version can read, and a file it cannot read throws. */
export const parseSoundRecords = (value: unknown): { sounds: SoundRecord[]; spent: Spent[] } => {
  const { records, spent } = parseAssetRecordsFile(value, 'sounds', recordSchema, spentSchema)
  return { sounds: records, spent }
}

const SOUND_RECORDS_CONFIG: AssetRecordsConfig<SoundRecord, Spent> = {
  fileName: 'sounds.json',
  recordsKey: 'sounds',
  recordSchema,
  spentSchema,
  unreadableError: 'sound-records-unreadable',
  retainFailedUpdates: true,
  holdsWords: record => record.words !== undefined,
  stripWords: record => { const kept: Partial<SoundRecord> = { ...record }; delete kept.words; return kept as SoundRecord },
  spentOf: records => records.filter(record => record.cost > 0)
    .map(record => ({ accountId: record.accountId, askedAt: record.askedAt, cost: record.cost, ...(record.state === 'making' ? { id: record.id } : {}) })),
}

/** The record of sounds made with ElevenLabs (ADR-0205, slice 12), backed by `AssetRecords`. */
export class SoundRecords extends AssetRecords<SoundRecord, Spent> {
  constructor(directory: string, options: AssetRecordsOptions) { super(directory, SOUND_RECORDS_CONFIG, options) }

  /** One sound's record, or undefined when Sotto holds none by that ID. */
  sound(id: string): Promise<SoundRecord | undefined> { return this.findRecord(id) }

  /** Every sound, newest first. */
  list(): Promise<readonly SoundRecord[]> { return this.listRecords() }

  /** Takes back the cost of a sound whose thread was forgotten while it was made, once ElevenLabs refused it. */
  refundForgotten(id: string): Promise<void> {
    return this.inTurn(async () => {
      await this.load()
      if (!this.spent.some(entry => entry.id === id)) return
      await this.write(this.records!, this.spent.filter(entry => entry.id !== id))
    })
  }

  /** Settles any sound still `making` when Sotto stopped as `stopped`, keeping its cost counted. Run once at start. */
  settleUnfinished(): Promise<void> {
    return this.inTurn(async () => {
      const records = await this.load()
      if (!records.some(record => record.state === 'making')) return
      await this.write(records.map(record => record.state === 'making' ? { ...record, state: 'failed' as const, failure: 'stopped' as const } : record))
    })
  }

  /** Removes forgotten threads' records, keeping what each cost by account and time alone. */
  async forgetThreads(threadIds: readonly string[]): Promise<void> { await this.forgetThreadRecords(threadIds) }

  /** What each ElevenLabs account's sounds cost in the month `now` falls in, by this computer's clock from the 1st. */
  monthSpent(now: Date = this.now()): Promise<ReadonlyMap<string, number>> {
    return this.monthTotal(now, record => record.cost, entry => entry.cost)
  }
}
