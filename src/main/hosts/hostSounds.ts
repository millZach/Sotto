import { SOUND_BYTES_MAX, SOUND_HOST_PART_BYTES, SOUND_HOST_PARTS_MAX, type HostSoundViews, type SoundView } from '../../shared/sounds'
import { looksLikeMp3 } from '../tools/elevenlabs/view'
import type { DesktopHostConnection } from './desktopHostRouter'
import { HostAssetViews, type HostAssetViewsOptions } from './hostAssetViews'

/** A paired host's sounds on this computer (ADR-0205; `plugin-elevenlabs-sounds`), backed by `HostAssetViews`. */

export type HostSoundsOptions = HostAssetViewsOptions<SoundView>

export class HostSounds extends HostAssetViews<SoundView, HostSoundViews> {
  protected override readonly guardStaleView = true

  constructor(options: HostSoundsOptions) { super(options); this.start() }

  bytes(key: string): Promise<Uint8Array | null> {
    return this.readVerifiedBytes(key, {
      maxBytes: SOUND_BYTES_MAX,
      partBytes: SOUND_HOST_PART_BYTES,
      maxParts: SOUND_HOST_PARTS_MAX,
      readPart: (views, id, offset, digest) => views.bytes(digest === undefined ? { id, offset } : { id, offset, digest }, ''),
      isValid: looksLikeMp3,
    })
  }

  protected remoteViews(connection: DesktopHostConnection): HostSoundViews | undefined {
    return connection.service.supportsPluginElevenLabsSounds === true ? connection.service.pluginElevenLabsSounds : undefined
  }

  protected subscribeRemote(hostId: string, views: HostSoundViews): () => void {
    return views.subscribe(news => { this.options.changed(this.keep(hostId, news.view)) })
  }
}
