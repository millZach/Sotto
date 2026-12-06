import React from 'react'
import { useLingui } from '@lingui/react/macro'
import { AlarmClock, AlarmClockOff, Archive, ArchiveRestore, Columns2, MessageSquare, Pencil } from 'lucide-react'
import { isThreadArchived } from '../../../shared/threadActivity'
import { WatcherOwl } from '../watcher/WatcherOwl'
import type { PaneMenuItem } from './PaneMenu'
import { rowMenuPressed } from './RowMenu'
import type { ThreadRow } from './threadFacts'
import { openBesidePressed, type ThreadChordLabel } from './threadShortcuts'
import type { PaneActions, RowMenuPanes, RowPaneActions } from './ThreadSidebar'

/** A menu row's keys, from a chord's label. */
export const menuKeys = (label: ThreadChordLabel | undefined): PaneMenuItem['shortcut'] => label === undefined ? undefined : { plain: label.plain, keys: label.keys }

/**
 * What a thread offers beyond opening it, the same from its sidebar row and from its tile on the collapsed rail
 * (ADR-0164), so the row's hover icons, its menu and the tile's menu cannot drift apart.
 */
export interface ThreadOffers {
  /** A pane stands focused on another thread, so this one can open beside it. */
  readonly beside: boolean
  readonly rename: boolean
  readonly watch: boolean
  /** Settle's and Restore's keys act on the focused thread, so only that thread's row and tile say them. */
  readonly shelfKeys: boolean
  /** F2 renames, unless one of dictation's shortcuts holds it. */
  readonly renameKey: boolean
}

export function rowOffers(row: ThreadRow, panes: RowPaneActions, focused: boolean): ThreadOffers {
  const archived = isThreadArchived(row.thread)
  return {
    // Beside the focused pane's own thread, which a row marked current only for a delegated thread in the pane is not.
    beside: panes.hasFocused && !focused,
    rename: !archived,
    // Watcher talks only to parent threads (#1217, Zach's pick B): a delegated thread offers no Watch; its parent does.
    watch: row.thread.kind !== 'watcher' && row.thread.kind !== 'watcher-history' && row.thread.delegatedBy === undefined,
    shelfKeys: focused,
    renameKey: panes.rowKeys?.rename ?? true,
  }
}

export function threadOffers(row: ThreadRow, panes: PaneActions): ThreadOffers {
  return rowOffers(row, { ...panes, hasFocused: panes.currentThreadId !== null }, panes.currentThreadId === row.thread.id)
}

/**
 * The keys a thread's row and its rail tile answer beyond Enter, the ones its menu names (ADR-0164): Open beside's keys
 * open it beside, Shift+F10 or the menu key open the menu, and F2 renames. Shift+F10 and F2 stand down where one of
 * dictation's shortcuts holds them.
 */
export function threadKeyDown(event: React.KeyboardEvent, offers: ThreadOffers, panes: RowMenuPanes, does: {
  readonly openBeside: () => void; readonly openMenu: () => void; readonly rename: () => void
}): void {
  if (offers.beside && panes.openBesideChord && openBesidePressed(event, panes.openBesideChord.chord, panes.openBesideChord.platform)) { event.preventDefault(); does.openBeside(); return }
  if (rowMenuPressed(event, panes.rowKeys?.menu ?? true)) { event.preventDefault(); does.openMenu(); return }
  if (event.key === 'F2' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && offers.rename && offers.renameKey) { event.preventDefault(); does.rename() }
}

/** Each of a thread's actions once, for its menu and its row's hover icons alike. */
export interface ThreadActions {
  readonly open: () => void
  readonly openBeside: () => void
  readonly rename: () => void
  /** Watch, or stop watching; absent without Watcher's bridge. */
  readonly watch?: (() => void) | undefined
  readonly settle: () => void
  readonly restore: () => void
  /** Opens the snooze menu (ADR-0175; Owl only), on an open thread's sidebar row. */
  readonly snooze?: (() => void) | undefined
  /** Wakes a snoozed thread now. */
  readonly wake?: (() => void) | undefined
  /**
   * Restores the whole project of a thread settled with it, on the Settled shelf by status, where no folder offers it
   * (ADR-0201, November 13, 2026). Absent under a project folder, whose head has it.
   */
  readonly restoreProject?: (() => void) | undefined
}

/** Where the thread stands as its menu opens. */
export interface ThreadMenuState {
  readonly offers: ThreadOffers
  /** Open in a pane already, so it is not offered beside. */
  readonly open: boolean
  /** Its own lane is running a command. */
  readonly busy: boolean
  /** Watcher watches it: Watch is ticked. */
  readonly watched: boolean
  /** A project is being settled or restored, so Restore project waits. */
  readonly projectBusy?: boolean | undefined
  /** Enter opens the thread from where the menu was opened. A rail tile whose press pops a Needs you card says no keys for Open. */
  readonly enterOpens: boolean
}

/**
 * A thread's row menu (ADR-0164): Open, Open beside, Rename, Watch and Settle, Restore or Restore project, each where
 * the thread offers it and with the keys that do the same from its row or its rail tile. A sidebar row and a rail tile
 * build it here, so the two say the same words with the same keys. The builder is called only while a menu is open.
 */
export function useThreadMenu(): (row: ThreadRow, panes: RowMenuPanes, state: ThreadMenuState, actions: ThreadActions) => PaneMenuItem[][] {
  const { t } = useLingui()
  return (row, panes, { offers, open, busy, watched, enterOpens, projectBusy }, actions) => [
    [{ id: 'open', label: t({ message: 'Open', comment: 'A sidebar row\'s menu: open the thread in the focused pane.' }), icon: <MessageSquare size={15} aria-hidden="true" />, shortcut: enterOpens ? { plain: 'Enter', keys: 'Enter' } : undefined, run: actions.open },
      ...offers.beside && !open ? [{ id: 'beside', label: t`Open beside`, icon: <Columns2 size={15} aria-hidden="true" />, shortcut: menuKeys(panes.openBesideChord?.label), run: actions.openBeside }] : []],
    [...offers.rename ? [{ id: 'rename', label: t({ message: 'Rename', comment: 'Rename the thread.' }), icon: <Pencil size={15} aria-hidden="true" />, shortcut: offers.renameKey ? { plain: 'F2', keys: 'F2' } : undefined, run: actions.rename }] : [],
      ...offers.watch && actions.watch !== undefined ? [{ id: 'watch', label: t({ message: 'Watch', context: 'Put a thread under Watcher\'s watch' }), icon: <WatcherOwl size={15} />, shown: watched, run: actions.watch }] : []],
    row.settledBy === null
      ? [...actions.wake ? [{ id: 'wake', label: t({ message: 'Wake now', comment: 'Bring a snoozed thread back to open work now.' }), icon: <AlarmClockOff size={15} aria-hidden="true" />, run: actions.wake }]
        : actions.snooze ? [{ id: 'snooze', label: t({ message: 'Snooze…', comment: 'Open the menu that snoozes the thread until a later time.' }), icon: <AlarmClock size={15} aria-hidden="true" />, run: actions.snooze }] : [],
        { id: 'settle', label: t({ message: 'Settle', comment: 'Settle the thread: put it away on the Settled shelf.' }), icon: <Archive size={15} aria-hidden="true" />, disabled: busy, shortcut: offers.shelfKeys ? menuKeys(panes.settleShortcut) : undefined, run: actions.settle }]
      : row.settledBy === 'thread'
        ? [{ id: 'restore', label: t({ message: 'Restore', comment: 'Restore a settled thread to open work.' }), icon: <ArchiveRestore size={15} aria-hidden="true" />, disabled: busy, shortcut: offers.shelfKeys ? menuKeys(panes.restoreShortcut) : undefined, run: actions.restore }]
        : row.settledBy === 'project' && actions.restoreProject !== undefined
          ? [{ id: 'restore-project', label: t`Restore project`, icon: <ArchiveRestore size={15} aria-hidden="true" />, disabled: projectBusy === true, run: actions.restoreProject }] : [],
  ]
}
