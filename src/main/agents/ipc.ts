import type { IpcMainAdapter, TrustedIpcSender } from '../ipc/registerIpc'
import type { HostService } from './hostService'
import { registerAgentIpcCore, type AgentIpcControl, type AgentIpcOptions } from './ipcCore'
import { chooseProjectDirectoryInElectron } from './projectDirectoryDialog'

export type { AgentIpcControl, AgentIpcOptions } from './ipcCore'
export { chooseProjectDirectoryInElectron } from './projectDirectoryDialog'

/**
 * The window's end of the host boundary. Reads still go straight to the coordinator, because the
 * window is in the same process; every command goes through the host service with the identity of
 * the client that sent it, which is the line a remote client would cross (ADR-0016).
 */
export function registerAgentIpc(
  ipc: IpcMainAdapter,
  control: AgentIpcControl,
  host: Pick<HostService, 'command'>,
  senders: () => readonly TrustedIpcSender[],
  options: AgentIpcOptions,
): () => void {
  return registerAgentIpcCore(ipc, control, host, senders, {
    ...options,
    chooseProjectDirectory: options.chooseProjectDirectory ?? chooseProjectDirectoryInElectron,
  })
}
