import { MODEL_3D_HOST_BYTES_MAX, MODEL_3D_HOST_PART_BYTES, type HostModelViews, type Model3dHostBytesRequest, type Model3dHostNews } from '../../../shared/models3d'
import { heldFileParts, orderedHostNews } from '../hostFileParts'
import { listModels, removeGoneModel, type ModelListSource } from './page'
import type { ThreeDModel } from './records'
import type { ModelProgress } from './service'
import { modelBytes, modelView, modelViewOf } from './view'

/** A headless host's 3D models as a recorded desktop reads them (`plugin-meshy-models`), over this host's records and checked file parts (`hostFileParts.ts`). */
const MODEL_3D_REMOVED_MAX = 2_000

export interface HostModelViewsWithNews extends HostModelViews {
  /** A 3D model changed: its view goes to every listener, in order, while its record is there. */
  changed(model: ThreeDModel, progress: ModelProgress | undefined): void
  /** Records went, with their forgotten threads. */
  removed(ids: readonly string[]): void
  close(): void
}

export function hostModelViews(source: ModelListSource): HostModelViewsWithNews {
  const files = heldFileParts<Model3dHostBytesRequest>((a, b) => a.id === b.id && a.part === b.part, request => modelBytes(source, { id: request.id, part: request.part }, MODEL_3D_HOST_BYTES_MAX), MODEL_3D_HOST_PART_BYTES)
  const news = orderedHostNews<Model3dHostNews>()
  return {
    list: async threadId => listModels(source, threadId),
    view: async id => modelViewOf(source, id),
    bytes: files.bytes,
    remove: async id => {
      const removal = await removeGoneModel(source, id)
      if (removal === 'removed') news.tell({ removed: [id] })
      return removal
    },
    subscribe: news.subscribe,
    changed: (model, progress) => {
      const shape = source.hasShape(model.id)
      news.enqueue(async () => await source.model(model.id) ? { changed: { threadId: model.threadId, view: await modelView(model, progress, shape) } } : null)
    },
    removed: ids => { for (let at = 0; at < ids.length; at += MODEL_3D_REMOVED_MAX) news.tell({ removed: ids.slice(at, at + MODEL_3D_REMOVED_MAX) }) },
    close: () => { news.close(); files.close() },
  }
}
