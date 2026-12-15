import { SOUND_BYTES_MAX, SOUND_HOST_PART_BYTES, type HostSoundViews, type SoundHostBytesRequest, type SoundHostNews } from '../../../shared/sounds'
import { heldFileParts, orderedHostNews } from '../hostFileParts'
import type { SoundRecord } from './records'
import { soundBytes, soundView, soundViewOf, type SoundViewSource } from './view'

/** A headless host's sounds as a recorded desktop reads them (`plugin-elevenlabs-sounds`), over this host's records and checked MP3 parts (`hostFileParts.ts`). */
export interface HostSoundViewsWithNews extends HostSoundViews {
  /** A sound's record changed: its view as it is now goes to every listener, in order, while its record is there. */
  changed(sound: SoundRecord): void
  close(): void
}

export function hostSoundViews(source: SoundViewSource): HostSoundViewsWithNews {
  const files = heldFileParts<SoundHostBytesRequest>((a, b) => a.id === b.id, request => soundBytes(source, request.id, SOUND_BYTES_MAX), SOUND_HOST_PART_BYTES)
  const news = orderedHostNews<SoundHostNews>()
  return {
    view: async id => soundViewOf(source, id),
    bytes: files.bytes,
    subscribe: news.subscribe,
    // The record as it is now, not as it was told: words cleared since are not sent again.
    changed: sound => news.enqueue(async () => { const now = await source.sound(sound.id); return now ? { threadId: now.threadId, view: await soundView(source, now) } : null }),
    close: () => { news.close(); files.close() },
  }
}
