import { createHash } from 'node:crypto'

/**
 * Shared byte-part holding and ordered-news delivery for a headless host's 3D models and sounds (ADR-0141, ADR-0205).
 * Each file is read whole and checked once, then held per client while more parts remain until its last part goes, a
 * part is asked for past its end, or `HELD_FILE_MS` passes, so parts are never mixed across a file change. No Electron.
 */
export const HELD_FILE_MS = 60_000
export type HostFileBytesPart = { data: string; total: number; digest: string } | null
interface Held<Request> { readonly request: Request; readonly digest: string; readonly bytes: Uint8Array; readonly timer: ReturnType<typeof setTimeout> }

/** Holds one checked file per client and cuts base64 parts from it until its last part goes or `HELD_FILE_MS` passes. */
export function heldFileParts<Request extends { readonly offset: number; readonly digest?: string | undefined }>(
  sameFile: (a: Request, b: Request) => boolean,
  readBytes: (request: Request) => Promise<Uint8Array | null>,
  partBytes: number,
) {
  const held = new Map<string, Held<Request>>()
  const active = new Map<string, number>()
  const letGo = (clientId: string): void => { const kept = held.get(clientId); if (kept) { clearTimeout(kept.timer); held.delete(clientId) } }
  let seq = 0
  let epoch = 0

  return {
    bytes: async (request: Request, clientId: string): Promise<HostFileBytesPart> => {
      if (!Number.isInteger(request.offset) || request.offset < 0) return null
      const kept = held.get(clientId)
      if (kept && sameFile(kept.request, request) && request.offset > 0 && kept.digest === request.digest) {
        if (request.offset >= kept.bytes.byteLength) { letGo(clientId); return null }
        if (request.offset + partBytes >= kept.bytes.byteLength) letGo(clientId)
        return slicePart(kept.bytes, kept.digest, request.offset, partBytes)
      }
      letGo(clientId)
      const started = epoch
      const turn = ++seq
      active.set(clientId, turn)
      let bytes: Uint8Array | null
      let isLatest: boolean
      try { bytes = await readBytes(request); isLatest = active.get(clientId) === turn } finally { if (active.get(clientId) === turn) active.delete(clientId) }
      if (!bytes || epoch !== started || request.offset >= bytes.byteLength) return null
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (request.offset > 0 && request.digest !== digest) return null
      if (request.offset + partBytes < bytes.byteLength && isLatest) {
        const timer = setTimeout(() => { if (held.get(clientId)?.timer === timer) held.delete(clientId) }, HELD_FILE_MS)
        timer.unref?.()
        held.set(clientId, { request, digest, bytes, timer })
      }
      return slicePart(bytes, digest, request.offset, partBytes)
    },
    close: (): void => { epoch += 1; active.clear(); for (const clientId of [...held.keys()]) letGo(clientId) },
  }
}

const slicePart = (bytes: Uint8Array, digest: string, offset: number, partBytes: number): HostFileBytesPart => {
  const end = Math.min(bytes.byteLength, offset + partBytes)
  return { data: Buffer.from(bytes.buffer, bytes.byteOffset + offset, end - offset).toString('base64'), total: bytes.byteLength, digest }
}

/** Delivers host news to listeners in order so a slower read never lands after a newer one. */
export function orderedHostNews<News>() {
  const listeners = new Set<(news: News) => void>()
  const tell = (news: News): void => { for (const listener of [...listeners]) { try { listener(news) } catch { /* A listener's failure is its own. */ } } }
  let sent: Promise<void> = Promise.resolve()
  return {
    subscribe: (listener: (news: News) => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    tell,
    enqueue: (read: () => Promise<News | null>): void => { if (listeners.size > 0) sent = sent.then(read).then(news => { if (news) tell(news) }, () => undefined) },
    close: (): void => { listeners.clear() },
  }
}
