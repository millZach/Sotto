import { bytesHaveRasterSignature } from '../../shared/agents'
import { hostEntityKey } from '../../shared/clientIdentity'
import { MODEL_3D_HOST_BYTES_MAX, MODEL_3D_HOST_PART_BYTES, MODEL_3D_HOST_PARTS_MAX, type HostModelViews, type Model3dBytesRequest, type Model3dListed, type Model3dRemoval, type Model3dView } from '../../shared/models3d'
import { glbProblem } from '../tools/meshy/glb'
import type { DesktopHostConnection } from './desktopHostRouter'
import { HOST_ASSET_KEPT_VIEWS, HostAssetViews, type HostAssetViewsOptions } from './hostAssetViews'

/** A paired host's 3D models on this computer (ADR-0141; `plugin-meshy-models`), backed by `HostAssetViews`. */

const STILL_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const

export interface HostModels3dOptions extends HostAssetViewsOptions<Model3dView> {
  readonly removed: (keys: string[]) => void
}

export class HostModels3d extends HostAssetViews<Model3dView, HostModelViews, HostModels3dOptions> {
  private readonly gone = new Set<string>()

  constructor(options: HostModels3dOptions) { super(options); this.start() }

  async list(threadKey?: string): Promise<Model3dListed[]> {
    const thread = threadKey === undefined ? undefined : this.onHost(threadKey)
    if (threadKey !== undefined && !thread) return []
    const stops: (() => void)[] = []
    try {
      const batches = await Promise.all([...this.options.connections()].map(async connection => {
        if (thread && connection.hostId !== thread.hostId) return null
        const views = this.availableViews(connection)
        if (!views) return null
        const read = this.trackHostRead(connection.hostId)
        stops.push(read.release)
        const found = await views.list(thread?.id).catch(() => [])
        if (read.changed()) return null
        // A record removed while the list was read is not listed, nor kept.
        const rows = found.flatMap(model => this.gone.has(hostEntityKey(connection.hostId, model.id)) ? [] : [this.listed(connection, model)])
        return { read, rows }
      }))
      return batches.flatMap(batch => batch && !batch.read.changed() ? batch.rows : [])
    } finally { for (const stop of stops) stop() }
  }

  bytes(request: Model3dBytesRequest): Promise<Uint8Array | null> {
    return this.readVerifiedBytes(request.id, {
      maxBytes: MODEL_3D_HOST_BYTES_MAX, partBytes: MODEL_3D_HOST_PART_BYTES, maxParts: MODEL_3D_HOST_PARTS_MAX,
      readPart: (views, id, offset, digest) => views.bytes(digest === undefined ? { id, part: request.part, offset } : { id, part: request.part, offset, digest }, ''),
      isValid: whole => request.part === 'still' ? STILL_TYPES.some(type => bytesHaveRasterSignature(type, whole)) : glbProblem(whole) === null,
    })
  }

  async remove(key: string): Promise<Model3dRemoval | 'away'> {
    const target = this.target(key)
    if (!target) return 'away'
    const removal = await target.views.remove(target.id)
    if (removal === 'removed' || removal === 'no-record') this.went(key)
    return removal
  }

  protected override isGone(key: string): boolean { return this.gone.has(key) }

  protected override toKeyedView(key: string, view: Model3dView): Model3dView {
    return {
      id: key, name: view.name, source: view.source, state: view.state, credits: view.credits, folder: view.folder, files: view.files,
      ...(view.stage !== undefined ? { stage: view.stage } : {}), ...(view.percent !== undefined ? { percent: view.percent } : {}),
      ...(view.secondsLeft !== undefined ? { secondsLeft: view.secondsLeft } : {}), ...(view.still !== undefined ? { still: view.still } : {}),
      ...(view.shape !== undefined ? { shape: view.shape } : {}), ...(view.failure !== undefined ? { failure: view.failure } : {}),
    }
  }

  protected remoteViews(connection: DesktopHostConnection): HostModelViews | undefined {
    return connection.service.supportsPluginMeshyModels === true ? connection.service.pluginMeshyModels : undefined
  }

  protected subscribeRemote(hostId: string, views: HostModelViews): () => void {
    return views.subscribe(news => {
      if (news.changed && !this.gone.has(hostEntityKey(hostId, news.changed.view.id))) this.options.changed(this.keep(hostId, news.changed.view))
      if (news.removed) {
        const keys = news.removed.map(id => hostEntityKey(hostId, id))
        for (const key of keys) this.went(key)
        this.options.removed(keys)
      }
    })
  }

  private went(key: string): void {
    this.kept.delete(key)
    this.gone.delete(key); this.gone.add(key)
    while (this.gone.size > HOST_ASSET_KEPT_VIEWS) this.gone.delete(this.gone.values().next().value!)
  }

  private listed(connection: DesktopHostConnection, model: Model3dListed): Model3dListed {
    const { computer: _named, ...own } = model
    void _named
    const view = this.keep(connection.hostId, own)
    return { ...own, ...view, threadId: hostEntityKey(connection.hostId, model.threadId), computer: connection.name }
  }
}
