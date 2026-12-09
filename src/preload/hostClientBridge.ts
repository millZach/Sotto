import { clientAgentState, hostEntityKey, mapHostReferences, parseHostEntityKey } from '../shared/clientIdentity'
import type { AgentState } from '../shared/agents'

/** One local host transport. Remote transports use the same projection, with their own host binding. */
export function hostClientBridge<T extends object>(bridge: T): T {
  let hostId: string | undefined
  let routed = false
  const decode = (id: string): string => {
    if (hostId === undefined) { if (routed && parseHostEntityKey(id)) throw new Error('This action runs on the host machine. Open it there.'); return id }
    const key = parseHostEntityKey(id)
    if (key === null) return id // New local drafts and pre-upgrade references have no host yet.
    if (key.hostId !== hostId) throw new Error('This action belongs to another host. Select that host before trying again.')
    return key.id
  }
  const isRoutedAgentState = (value: Record<string, unknown>): boolean =>
    routed || value.clientScoped === true || (Array.isArray(value.kept) && value.kept.includes('clientScoped'))
  const updateRoutedHostId = (value: Record<string, unknown>): void => {
    routed = true
    // Incremental kept-parts broadcasts omit `connections` when unchanged; preserve the current local hostId then.
    if (Array.isArray(value.kept) && value.kept.includes('connections')) return
    const connections = value.connections as AgentState['connections'] | undefined
    hostId = connections?.find(item => item.kind === 'local')?.hostId
  }
  const receive = (value: unknown, agentPayload = false): unknown => {
    if (value && typeof value === 'object' && 'host' in value) {
      const record = value as Record<string, unknown>
      if (agentPayload && isRoutedAgentState(record)) {
        updateRoutedHostId(record)
        return value
      }
      if ('configuration' in record) {
        const state = value as AgentState
        if (state.clientScoped) { updateRoutedHostId(record); return state }
        const nextHost = state.hostId ?? state.host.hostId
        if (hostId !== undefined && nextHost !== undefined && hostId !== nextHost) throw new Error('The host identity changed. Reconnect before continuing.')
        hostId = nextHost ?? hostId
        return clientAgentState(state)
      }
    }
    return hostId === undefined ? value : mapHostReferences(value, id => parseHostEntityKey(id) ? id : hostEntityKey(hostId, id))
  }
  // A remote host's thread has no cloud iPhone here (ADR-0047): wrapped, so a host-scoped thread ID reaching this local
  // bridge is refused.
  const domains = new Set(['agents', 'terminal', 'browser', 'cloudIphone', 'gitChanges', 'files', 'subagents', 'antigravitySwarm', 'requestDrafts', 'memory', 'visuals'])
  // These members return their unsubscribe immediately. Every other call in these domains returns a Promise.
  const subscriptions = new Set([
    'agents.onState', 'agents.onThreadDetail', 'terminal.onEvent', 'browser.onEvent', 'browser.onFrame',
    'cloudIphone.onEvent', 'gitChanges.onChanged', 'files.onDownloadProgress', 'subagents.onChanged', 'requestDrafts.onChanged', 'memory.onChanged',
  ])
  // Files, Changes and Agents read a paired host's thread through main, which sends the read to that host (ADR-0025,
  // October 5 amendment): these calls keep another host's key. Every other call naming another host is refused here.
  // A link's Markdown file is read the same way, and main itself says a link's file cannot be shown in a folder here (ADR-0120).
  // So are a linked file's place, preview and download, and main says that a host's file cannot be opened here (November 12 amendment).
  const hostReads: Readonly<Record<string, ReadonlySet<string>>> = {
    files: new Set(['list', 'preview', 'copyPath', 'previewLink', 'revealLink', 'openLink', 'linkedFile', 'download', 'stopDownload']), gitChanges: new Set(['list', 'review', 'copyPath']), subagents: new Set(['page', 'assignments']), antigravitySwarm: new Set(['read', 'image']),
    // An interactive visual's page is asked of main, which says itself that a paired host's page is on another computer.
    visuals: new Set(['open']),
    // A thread on a paired host opens its terminal over SSH from this computer (ADR-0183): main knows the key names a host.
    terminal: new Set(['list', 'create', 'read', 'write', 'resize', 'interrupt', 'close', 'reopen', 'pasteImage']),
    // A thread on a paired host browses in that host's Chromium (ADR-0198): main sends its browser calls to that host, and
    // refuses in words what a host's page does not take.
    browser: new Set(['list', 'create', 'navigate', 'back', 'forward', 'reload', 'close', 'mount', 'openLink', 'tasks', 'share', 'controlTask', 'answerAction', 'stopGrant',
      'viewport', 'capture', 'point', 'input', 'watch', 'unwatch', 'available']),
  }
  const elsewhere = (id: string): boolean => { const key = parseHostEntityKey(id); return key !== null && key.hostId !== hostId }
  const wrap = (object: object, domain?: string): object => Object.freeze(Object.fromEntries(Object.entries(object).map(([name, member]) => {
    if (!domain) return [name, domains.has(name) && member && typeof member === 'object' ? wrap(member as object, name) : member]
    if (typeof member !== 'function') return [name, member]
    const call = (...args: unknown[]): unknown => {
      let outgoing: unknown[] = args
      if (args.length > 0) {
        let copy: unknown[] | undefined
        for (let i = 0; i < args.length; i++) {
          const arg = args[i]
          let mapped: unknown
          if (typeof arg === 'function') {
            mapped = (value: unknown) => (arg as (value: unknown) => void)(routed && domain === 'agents' && name !== 'onState' ? value : receive(value, domain === 'agents'))
          } else if (routed && domain === 'agents') {
            mapped = arg
          } else if (typeof arg === 'string' && domain === 'agents' && (name === 'threadDetail' || name === 'workingCopyOptions' || name === 'startHandover')) {
            mapped = decode(arg)
          } else {
            mapped = mapHostReferences(arg, id => routed && (domain === 'requestDrafts' && parseHostEntityKey(id)?.hostId !== hostId || hostReads[domain]?.has(name) && elsewhere(id)) ? id : decode(id))
          }
          if (!Object.is(mapped, arg)) {
            copy ??= args.slice()
            copy[i] = mapped
          }
        }
        if (copy !== undefined) outgoing = copy
      }
      const result: unknown = Reflect.apply(member, object, outgoing)
      return result instanceof Promise ? result.then(value => routed && domain === 'agents' && name !== 'get' && name !== 'command' ? value : receive(value, domain === 'agents')) : result
    }
    return [name, subscriptions.has(`${domain}.${name}`) ? call : async (...args: unknown[]) => call(...args)]
  })))
  return Object.freeze(wrap(bridge)) as T
}
