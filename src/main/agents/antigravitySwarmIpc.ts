import { i18n } from '@lingui/core'
import { msg, t } from '@lingui/core/macro'
import { z } from 'zod'
import {
  ANTIGRAVITY_SWARM_IMAGE,
  ANTIGRAVITY_SWARM_READ,
  antigravitySwarmImageRequestSchema,
  antigravitySwarmReadRequestSchema,
  emptyAntigravitySwarmBoard,
  type AntigravitySwarmBoard,
  type AntigravitySwarmImage,
  type AntigravitySwarmImageRequest,
  type AntigravitySwarmReadRequest,
} from '../../shared/antigravitySwarm'
import { namesHostThread } from '../../shared/clientIdentity'
import { isAuthorizedIpcSender, type IpcMainAdapter, type TrustedIpcSender } from '../ipc/registerIpc'
import type { HostThreadToolReads } from './threadToolReads'

/** Each call's arguments, checked against schemas built once rather than on every call. */
const readArguments = z.tuple([antigravitySwarmReadRequestSchema])
const imageArguments = z.tuple([antigravitySwarmImageRequestSchema])

const UNAVAILABLE = msg`Swarm board cannot reach the host machine from this window. Nothing was changed. Restart Sotto and try again.`

export interface LocalAntigravitySwarmReader {
  read(request: AntigravitySwarmReadRequest): Promise<AntigravitySwarmBoard>
  image(request: AntigravitySwarmImageRequest): Promise<AntigravitySwarmImage>
}

/**
 * Read-only IPC for Antigravity native `/swarm` boards (ADR-0223). Local threads read from this computer's
 * Antigravity app-data folder (and live ACP fallback); paired-host threads forward through `hosted` (`DesktopHostRouter`).
 */
export function registerAntigravitySwarmIpc(
  ipc: IpcMainAdapter,
  local: LocalAntigravitySwarmReader | undefined,
  senders: () => readonly TrustedIpcSender[],
  hosted?: Pick<HostThreadToolReads, 'antigravitySwarmRead' | 'antigravitySwarmImage'>,
): () => void {
  ipc.handle(ANTIGRAVITY_SWARM_READ, (event, ...args) => {
    if (!isAuthorizedIpcSender(event, senders(), ['main'])) throw new Error(t`Open Swarm board in the main Sotto window.`)
    const [request] = readArguments.parse(args)
    if (!namesHostThread(request)) return local ? local.read(request) : Promise.resolve(emptyAntigravitySwarmBoard(request.threadId))
    if (!hosted?.antigravitySwarmRead) throw new Error(i18n._(UNAVAILABLE))
    return hosted.antigravitySwarmRead(request)
  })
  ipc.handle(ANTIGRAVITY_SWARM_IMAGE, (event, ...args) => {
    if (!isAuthorizedIpcSender(event, senders(), ['main'])) throw new Error(t`Open Swarm board in the main Sotto window.`)
    const [request] = imageArguments.parse(args)
    if (!namesHostThread(request)) return local ? local.image(request) : Promise.resolve(null)
    if (!hosted?.antigravitySwarmImage) throw new Error(i18n._(UNAVAILABLE))
    return hosted.antigravitySwarmImage(request)
  })
  return () => {
    ipc.removeHandler(ANTIGRAVITY_SWARM_READ)
    ipc.removeHandler(ANTIGRAVITY_SWARM_IMAGE)
  }
}
