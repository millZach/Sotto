import { createHash } from 'node:crypto'
import { hostEntityKey, parseHostEntityKey } from '../../shared/clientIdentity'
import type { DesktopHostConnection } from './desktopHostRouter'

/** The most host views kept for a line while its host is away. */
export const HOST_ASSET_KEPT_VIEWS = 2_000

export interface HostAssetViewsOptions<View> {
  readonly connections: () => Iterable<DesktopHostConnection>
  readonly subscribeConnected: (listener: (connection: DesktopHostConnection) => void) => () => void
  readonly subscribeRemoved: (listener: (hostId: string) => void) => () => void
  readonly localHostId: () => string | undefined
  readonly changed: (view: View) => void
}

export interface HostAssetBytesSpec<RemoteViews> {
  readonly maxBytes: number
  readonly partBytes: number
  readonly maxParts: number
  readonly readPart: (views: RemoteViews, id: string, offset: number, digest?: string) => Promise<{ readonly data: string; readonly total: number; readonly digest: string } | null>
  readonly isValid: (whole: Uint8Array) => boolean
}

type ActiveCounter = { count: number; gen: number }

/**
 * Shared desktop-side bridge for paired-host asset views (`HostModels3d`, `HostSounds`): keys remote records with
 * `hostEntityKey`, caches up to `HOST_ASSET_KEPT_VIEWS` views for offline display (evicting the least recently
 * updated), guards in-flight reads in O(1) against host removal and (when opted in) newer updates without retaining
 * state at rest, and verifies chunked base64 byte transfers by SHA-256.
 */
export abstract class HostAssetViews<
  View extends { readonly id: string },
  RemoteViews extends { view(id: string): Promise<View | null> },
  Options extends HostAssetViewsOptions<View> = HostAssetViewsOptions<View>,
> {
  protected readonly kept = new Map<string, View>()
  protected readonly guardStaleView: boolean = false
  private readonly heard = new Map<string, () => void>()
  /** O(1) generation counters per active host/key; each entry exists only while a read is in flight (empty at rest). */
  private readonly hostReads = new Map<string, ActiveCounter>()
  private readonly keyReads = new Map<string, ActiveCounter>()
  private stopConnected: (() => void) | undefined
  private stopRemoved: (() => void) | undefined

  protected constructor(protected readonly options: Options) {}

  protected start(): void {
    this.stopConnected = this.options.subscribeConnected(connection => { this.listen(connection) })
    this.stopRemoved = this.options.subscribeRemoved(hostId => { this.forget(hostId) })
    for (const connection of this.options.connections()) this.listen(connection)
  }

  protected abstract remoteViews(connection: DesktopHostConnection): RemoteViews | undefined
  protected abstract subscribeRemote(hostId: string, views: RemoteViews): () => void
  protected isGone(key: string): boolean { void key; return false }
  protected toKeyedView(key: string, view: View): View { return { ...view, id: key } }

  onHost(key: string): { readonly hostId: string; readonly id: string } | null {
    const parsed = parseHostEntityKey(key)
    return parsed && parsed.hostId !== this.options.localHostId() ? parsed : null
  }

  async view(key: string): Promise<View | null> {
    const target = this.target(key)
    if (!target) return this.kept.get(key) ?? null
    const hostId = target.connection.hostId
    const hostRead = this.acquireCounter(this.hostReads, hostId)
    const keyRead = this.guardStaleView ? this.acquireCounter(this.keyReads, key) : undefined
    try {
      const view = await target.views.view(target.id).catch(() => undefined)
      if (this.isGone(key) || hostRead.changed()) return null
      if (keyRead?.changed()) return this.kept.get(key) ?? null
      if (view === undefined) return this.kept.get(key) ?? null
      if (view === null) { this.kept.delete(key); return null }
      return this.keep(hostId, view)
    } finally {
      hostRead.release()
      keyRead?.release()
    }
  }

  close(): void {
    this.stopConnected?.(); this.stopRemoved?.()
    this.stopConnected = undefined; this.stopRemoved = undefined
    for (const stop of this.heard.values()) stop()
    this.heard.clear()
  }

  protected trackHostRead(hostId: string): { readonly changed: () => boolean; readonly release: () => void } {
    return this.acquireCounter(this.hostReads, hostId)
  }

  protected availableViews(connection: DesktopHostConnection): RemoteViews | undefined {
    return connection.kind === 'remote' && connection.available?.() !== false ? this.remoteViews(connection) : undefined
  }

  protected async readVerifiedBytes(key: string, spec: HostAssetBytesSpec<RemoteViews>): Promise<Uint8Array | null> {
    const target = this.target(key)
    if (!target) return null
    try {
      const first = await spec.readPart(target.views, target.id, 0)
      if (!first || first.total < 0 || first.total > spec.maxBytes) return null
      const whole = new Uint8Array(first.total)
      let answer = first, offset = 0
      for (let parts = 0; parts < spec.maxParts; parts += 1) {
        const piece = Buffer.from(answer.data, 'base64')
        if (answer.digest !== first.digest || answer.total !== first.total || piece.byteLength !== Math.min(spec.partBytes, first.total - offset)) return null
        whole.set(piece, offset)
        offset += piece.byteLength
        if (offset === first.total) break
        const next = await spec.readPart(target.views, target.id, offset, first.digest)
        if (!next) return null
        answer = next
      }
      if (offset !== first.total || createHash('sha256').update(whole).digest('hex') !== first.digest) return null
      return spec.isValid(whole) ? whole : null
    } catch { return null }
  }

  protected target(key: string): { readonly connection: DesktopHostConnection; readonly views: RemoteViews; readonly id: string } | null {
    const named = this.onHost(key)
    if (!named) return null
    for (const connection of this.options.connections()) {
      if (connection.hostId !== named.hostId) continue
      const views = this.availableViews(connection)
      return views ? { connection, views, id: named.id } : null
    }
    return null
  }

  protected keep(hostId: string, view: View): View {
    const key = hostEntityKey(hostId, view.id)
    const keyed = this.toKeyedView(key, view)
    const counter = this.keyReads.get(key)
    if (counter) counter.gen += 1
    this.kept.delete(key); this.kept.set(key, keyed)
    while (this.kept.size > HOST_ASSET_KEPT_VIEWS) this.kept.delete(this.kept.keys().next().value!)
    return keyed
  }

  private acquireCounter(map: Map<string, ActiveCounter>, key: string): { readonly changed: () => boolean; readonly release: () => void } {
    let entry = map.get(key)
    if (!entry) { entry = { count: 0, gen: 0 }; map.set(key, entry) }
    entry.count += 1
    const gen = entry.gen
    return {
      changed: () => entry.gen !== gen,
      release: () => { entry.count -= 1; if (entry.count === 0 && map.get(key) === entry) map.delete(key) },
    }
  }

  private forget(hostId: string): void {
    this.heard.get(hostId)?.(); this.heard.delete(hostId)
    const hostRead = this.hostReads.get(hostId)
    if (hostRead) hostRead.gen += 1
    const prefix = hostEntityKey(hostId, '')
    for (const key of [...this.kept.keys()]) if (key.startsWith(prefix)) this.kept.delete(key)
  }

  private listen(connection: DesktopHostConnection): void {
    this.heard.get(connection.hostId)?.(); this.heard.delete(connection.hostId)
    if (connection.kind !== 'remote') return
    const views = this.remoteViews(connection)
    if (!views) return
    this.heard.set(connection.hostId, this.subscribeRemote(connection.hostId, views))
  }
}
