import React, { useCallback, useEffect, useRef, type ReactNode } from 'react'
import { useToolsPanelChrome } from '../tools/toolsPanelStore'
import { ToolsPanel } from '../tools/ToolsPanel'
import { PaneTerminalDrawer, usePaneTerminalWorkspace } from '../tools/PaneTerminalDrawer'
import { useOwlFeature } from '../state/owlFeature'
import { useAgents } from './AgentContext'
import { ThreadsView, type ThreadPaneSlot, type ThreadPaneSlotProps, type ThreadToolsSlot, type ThreadsViewProps } from './ThreadsView'
import { ThreadWorkingCopy, ThreadWorkingCopyNotice } from './ThreadWorkingCopy'
import { threadMachineName } from '../tools/TerminalSurface'

// The pane slots are made once, here rather than inline, so each pane's memo boundary sees the same slot on every update
// and redraws only for what the slot is handed (#993).
const tools: ThreadToolsSlot = props => <ToolsPanel {...props} />
const paneWorkingCopy: ThreadPaneSlot = ({ row, command }) => <ThreadWorkingCopy key={`working-copy-chip-${row.thread.id}`} thread={row.thread} project={row.project} command={command} />
const paneNotice: ThreadPaneSlot = ({ row, command, focusPrompt }) => <ThreadWorkingCopyNotice key={`working-copy-${row.thread.id}`} thread={row.thread} project={row.project} command={command} onRecovered={focusPrompt} />
/** A thread on a paired host has a drawer only where its shell can run over SSH (ADR-0183; Owl only). Otherwise its pane says where its terminal is. */
const localPaneTerminal = ({ row }: ThreadPaneSlotProps): boolean => row.thread.remoteHost !== true
const everyPaneTerminal = (): boolean => true
const paneDrawerFor = (hosted: boolean): ThreadPaneSlot => ({ row, state }) => row.thread.remoteHost && !hosted ? null : <PaneTerminalDrawer key={`terminal-drawer-${row.thread.id}`} threadId={row.thread.id} thread={row.thread} project={row.project}
  machine={row.thread.remoteHost ? threadMachineName(state, row.thread) : undefined} />
const LOCAL_DRAWER = paneDrawerFor(false)
const HOSTED_DRAWER = paneDrawerFor(true)

/** Connect the shared tools surface, each pane's actual working copy and its own terminal drawer to the workspace. */
export function ThreadWorkspace(props: Pick<ThreadsViewProps, 'now' | 'updateControl'>): ReactNode {
  const { command, state } = useAgents()
  const hostedTerminal = useOwlFeature('paired-host-terminal')
  const paneTerminal = hostedTerminal ? everyPaneTerminal : localPaneTerminal
  const paneDrawer = hostedTerminal ? HOSTED_DRAWER : LOCAL_DRAWER
  const chrome = useToolsPanelChrome()
  const panes = useRef<readonly string[]>([])
  const mounted = useRef(true)
  const latestCommand = useRef(command)
  latestCommand.current = command
  const pin = useRef(chrome.pinnedThreadId)
  pin.current = chrome.pinnedThreadId
  const observe = useCallback((threadIds: readonly string[]): void => {
    // Parent cleanup already released observations; ignore the child page's later teardown report.
    if (!mounted.current) return
    panes.current = threadIds
    const ids = new Set(threadIds)
    if (pin.current !== null) ids.add(pin.current)
    void command({ type: 'observe-threads', threadIds: [...ids] })
  }, [command])
  // Workspace lifetime is independent of changing command closures. Establish it before refreshing
  // the pin, including React's StrictMode setup replay; genuine teardown uses the latest command.
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; void latestCommand.current({ type: 'observe-threads', threadIds: [] }) }
  }, [])
  useEffect(() => { observe(panes.current) }, [chrome.pinnedThreadId, observe])

  usePaneTerminalWorkspace(state?.activeThreadId, panes)

  // Tools and each pane's Terminal drawer are rows of the pane's ··· menu (ADR-0163).
  return <ThreadsView {...props} tools={tools} paneTools paneTerminal={paneTerminal}
    paneWorkingCopy={paneWorkingCopy} paneNotice={paneNotice} paneDrawer={paneDrawer} onPaneThreadsChange={observe} />
}
