import type { CheckQueueEntry, CheckQueuesBridge, CheckQueuesView, MachineChecks } from '../../../shared/checkQueue'
import { useOwlFeature } from '../state/owlFeature'
import { SharedBridgeStore, useSharedBridgeValue } from './sharedBridgeStore'

/**
 * Every machine's check queue as main last sent it (#1312, fourth part, Zach's pick C), shared by the machines line, the
 * machine's panel and Tools › Agents. Read once when the first of them appears, then kept current by main's pushes, which
 * come only when a queue changes; nothing reads on a timer. Forgotten once nothing shows it.
 */
export const checkQueuesStore = new SharedBridgeStore<CheckQueuesBridge, CheckQueuesView>(bridge => bridge.read())

/** An end-to-end run's queues, in place of main's (`createE2ECheckQueuesBridge`). */
let standIn: CheckQueuesBridge | undefined
export function setCheckQueuesStandIn(bridge: CheckQueuesBridge | undefined): void { standIn = bridge }

/**
 * Every machine's check queue, or null where Work across machines is off or main offers no queues (stable, or Watcher off),
 * and until the first read answers.
 */
export function useCheckQueues(bridge: CheckQueuesBridge | undefined = standIn ?? window.sotto?.checks): CheckQueuesView | null {
  return useSharedBridgeValue(checkQueuesStore, useOwlFeature('cross-machine-work') ? bridge : undefined)
}

/** One machine's queue, by whether it is this computer or by its host ID. */
export function machineChecksOf(view: CheckQueuesView | null, machine: { readonly thisComputer: boolean; readonly hostId: string | undefined }): MachineChecks | undefined {
  return view?.machines.find(item => machine.thisComputer ? item.thisComputer : !item.thisComputer && item.hostId === machine.hostId)
}

/** Where a thread's check stands: its machine's queue and its place there, the running check at 0; undefined for any other thread. */
export function checkOfThread(view: CheckQueuesView | null, threadId: string): { readonly machine: MachineChecks; readonly at: number } | undefined {
  for (const machine of view?.machines ?? []) {
    const at = machine.checks.findIndex(check => check.thread === threadId)
    if (at !== -1) return { machine, at }
  }
  return undefined
}

/** A check a thread delegated whose own thread is not made yet: it waits its turn, or its turn has only just come. */
export interface UnmadeCheck { readonly machine: MachineChecks; readonly check: CheckQueueEntry; readonly at: number }
/** The checks `owners` delegated whose threads `made` does not hold yet, in the order their machines' queues list them. */
export function unmadeChecks(view: CheckQueuesView | null, owners: ReadonlySet<string>, made: (threadId: string) => boolean): UnmadeCheck[] {
  const found: UnmadeCheck[] = []
  for (const machine of view?.machines ?? []) machine.checks.forEach((check, at) => {
    if (check.whose === 'thread' && check.by !== undefined && owners.has(check.by) && check.thread !== undefined && !made(check.thread)) found.push({ machine, check, at })
  })
  return found
}
