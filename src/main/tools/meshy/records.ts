import { z } from 'zod'
import { MODEL_3D_FAILURES, MODEL_3D_STAGES, MODEL_3D_STATES } from '../../../shared/models3d'
import { ASSET_RECORDS_KEPT, AssetRecords, parseAssetRecordsFile, type AssetRecordsConfig } from '../assetRecords'
import { MESHY_CREDITS, MESHY_FORMATS, MESHY_TASK_ID, MESHY_TRIANGLES_MAX, MESHY_TRIANGLES_MIN, MESHY_WORDS_MAX } from './api'

/**
 * What became of a 3D model. `making` while Meshy works on it, at the `shape`, the `texture` or fetching the `files`;
 * `done` with its files in the thread's folder; `failed` when Meshy or the folder would not have it; `lost` when Meshy
 * no longer has it, or Sotto cannot tell what became of it, and nothing more will be charged.
 */
export const MODEL_STATES = MODEL_3D_STATES
export const MODEL_STAGES = MODEL_3D_STAGES
/**
 * Why a 3D model was not made, in one word: Meshy `refused` the key, the account had `no-credits`, Meshy `rejected`
 * the words or the photo, Meshy `failed` making it, a file was `too-large`, the `folder` would not take the files,
 * the Meshy account that asked is gone (`no-account`), or its key could not be read, as while the credential store is
 * `locked`. A `lost` 3D model says `expired` when its three days passed,
 * `stopped` when Sotto stopped before it knew whether Meshy took it, and `unreachable` when Meshy gave no answer Sotto
 * could read as it was asked; those last two keep their credits counted, since Meshy may have taken them.
 */
export const MODEL_FAILURES = MODEL_3D_FAILURES

/** How long Meshy keeps what its API made below Enterprise, and so how long Sotto keeps trying to fetch it. */
export const MODEL_KEPT_MS = 3 * 24 * 60 * 60_000
/** The newest records kept. A record is small; this only stops the file growing without end. */
export const MODEL_RECORDS_KEPT = ASSET_RECORDS_KEPT

const at = z.string().datetime()
const fileName = z.string().min(1).max(200)
const taskId = z.string().regex(MESHY_TASK_ID)
/**
 * Meshy's own task IDs, which nothing outside this folder reads, and the task being asked for while Meshy has not yet
 * answered: one Sotto stopped during may have been taken and charged, so it is never asked for again.
 */
const jobSchema = z.object({ preview: taskId, refine: taskId, photo: taskId, asking: z.enum(['preview', 'refine', 'photo']) }).partial()
const recordSchema = z.object({
  id: z.string().min(1).max(100),
  threadId: z.string().min(1).max(500),
  accountId: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  /** The words sent, kept only while Keep local history is on; or the photo's file name, never the photo. */
  source: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('words'), words: z.string().max(MESHY_WORDS_MAX).optional() }),
    z.object({ kind: z.literal('photo'), fileName }),
  ]),
  /** The thread's working folder, and the real folder inside it the files go into. */
  root: z.string().min(1),
  folder: z.string().min(1),
  formats: z.array(z.enum(MESHY_FORMATS)).min(1),
  triangles: z.number().int().min(MESHY_TRIANGLES_MIN).max(MESHY_TRIANGLES_MAX).optional(),
  state: z.enum(MODEL_STATES),
  stage: z.enum(MODEL_STAGES).optional(),
  /** What it cost, from Meshy's price table when each task was asked for, less any Meshy refunded. */
  credits: z.number().int().nonnegative(),
  askedAt: at,
  endedAt: at.optional(),
  /** The files' names in `folder`, the still picture first when there is one. */
  files: z.array(fileName),
  still: fileName.optional(),
  failure: z.enum(MODEL_FAILURES).optional(),
  job: jobSchema,
})
/**
 * What a forgotten thread's 3D model cost, kept so forgetting a thread never lowers the month's count: the account,
 * when it was asked for and the credits, and nothing else (Bug Bot on #2593, L4). Kept for two months at most.
 */
const spentSchema = z.object({ accountId: z.string().min(1).max(200), askedAt: at, credits: z.number().int().positive() }).strict()
type Spent = z.infer<typeof spentSchema>

/** A 3D model's record as this folder keeps it, with Meshy's task IDs. */
export type ModelRecord = z.infer<typeof recordSchema>
/** Reads `3d-models.json`: every record and forgotten cost this version can read, and a file it cannot read throws. */
export const parseModelRecords = (value: unknown): { models: ModelRecord[]; spent: Spent[] } => {
  const { records, spent } = parseAssetRecordsFile(value, 'models', recordSchema, spentSchema)
  return { models: records, spent }
}
export type MeshyJob = ModelRecord['job']
/** A 3D model as the rest of Sotto sees it: the record without Meshy's task IDs. */
export type ThreeDModel = Omit<ModelRecord, 'job'>

/** The record without Meshy's task IDs, for anything outside this folder. */
export function modelOf(record: ModelRecord): ThreeDModel {
  const model: Partial<ModelRecord> = { ...record }
  delete model.job
  return model as ThreeDModel
}

const MODEL_RECORDS_CONFIG: AssetRecordsConfig<ModelRecord, Spent> = {
  fileName: '3d-models.json',
  recordsKey: 'models',
  recordSchema,
  spentSchema,
  holdsWords: record => record.source.kind === 'words' && record.source.words !== undefined,
  stripWords: record => ({ ...record, source: { kind: 'words' } }),
  spentOf: records => records.filter(record => record.credits > 0)
    .map(record => ({ accountId: record.accountId, askedAt: record.askedAt, credits: record.credits })),
}

/** The record of 3D models (ADR-0141): one small file in Sotto's data folder, newest first, backed by `AssetRecords`. */
export class ModelRecords extends AssetRecords<ModelRecord, Spent> {
  /** `kept` is the most records kept: MODEL_RECORDS_KEPT unless a test says fewer. */
  constructor(directory: string, options: { readonly historyEnabled: () => boolean; readonly kept?: number }) {
    super(directory, MODEL_RECORDS_CONFIG, options)
  }

  /** Every 3D model, newest first. */
  async list(): Promise<readonly ThreeDModel[]> { return (await this.listRecords()).map(modelOf) }

  /** One 3D model, by its ID. */
  async model(id: string): Promise<ThreeDModel | undefined> { const record = await this.findRecord(id); return record ? modelOf(record) : undefined }

  /** One 3D model's record, with Meshy's task IDs, for this folder's own use. */
  record(id: string): Promise<ModelRecord | undefined> { return this.findRecord(id) }

  /** The records still being made, oldest first: what is picked up on start. */
  unfinished(): Promise<readonly ModelRecord[]> {
    return this.inTurn(async () => (await this.load()).filter(record => record.state === 'making').reverse())
  }

  /** Removes forgotten threads' records, keeping what each cost, and resolves with the removed 3D model IDs. */
  forgetThreads(threadIds: readonly string[]): Promise<readonly string[]> { return this.forgetThreadRecords(threadIds) }

  /**
   * Removes one record, as the user's Remove from 3D models does for one whose files are gone (ADR-0141), and only
   * while `may` still holds of it. The files it names are not touched; what it cost stays counted.
   */
  remove(id: string, may: (model: ThreeDModel) => boolean): Promise<boolean> {
    return this.removeRecord(id, record => may(modelOf(record)))
  }

  /**
   * The credits each Meshy account's 3D models took in the month `now` falls in, by this computer's clock: from the
   * 1st (Zach's pick on November 15, 2026). One still being made counts at what it will cost in full, so a second asked
   * for meanwhile cannot slip under the limit before the first one's texture is asked for.
   */
  monthCredits(now: Date = new Date()): Promise<ReadonlyMap<string, number>> {
    return this.monthTotal(now, record => record.state === 'making' ? Math.max(record.credits, fullCost(record)) : record.credits, entry => entry.credits)
  }
}

/** What a 3D model costs in full: a shape and a texture from words, or one task from a photo. */
function fullCost(record: ModelRecord): number { return record.source.kind === 'words' ? MESHY_CREDITS.preview + MESHY_CREDITS.refine : MESHY_CREDITS.photo }
