import React, { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, Image as ImageIcon, Layers, MessageSquare, RefreshCw, Users, X } from 'lucide-react'
import { i18n, type MessageDescriptor } from '@lingui/core'
import { msg, plural } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import type {
  AntigravitySwarmBoard,
  AntigravitySwarmBridge,
  AntigravitySwarmGroupStatus,
  AntigravitySwarmMember,
  AntigravitySwarmMemberState,
  AntigravitySwarmMessage,
  AntigravitySwarmScreenshot,
} from '../../../shared/antigravitySwarm'
import { shownCount } from '../state/interfaceNumbers'
import { ToolsChrome } from './ToolsChrome'
import { SwarmBoardStore, swarmBoardStore, useSwarmBoard, useSwarmImage, windowAntigravitySwarmBridge } from './swarmBoardStore'
import './swarmSurface.css'

const POLL_MS = 2_000
const ERROR_BACKOFF_POLL_MS = 30_000
const LONG_POST_CHARS = 420
const LONG_POST_LINES = 6
const MENTION_SPLIT_RE = /(@#?[A-Za-z0-9][A-Za-z0-9_-]{0,63})/gu

type SwarmViewTab = 'overview' | 'board' | 'timeline'

const MEMBER_STATE_LABELS: Record<AntigravitySwarmMemberState, MessageDescriptor> = {
  working: msg({ message: 'Working', comment: 'An Antigravity swarm member that is actively working.' }),
  waiting: msg({ message: 'Waiting', comment: 'An Antigravity swarm member asleep on the board until mentioned.' }),
  stopped: msg({ message: 'Stopped', comment: 'An Antigravity swarm member that is not loaded.' }),
  killed: msg({ message: 'Killed', comment: 'An Antigravity swarm member that has been ended.' }),
}

const GROUP_STATUS_LABELS: Record<AntigravitySwarmGroupStatus, MessageDescriptor> = {
  working: msg({ message: 'Working', comment: 'A swarm work group with at least one working member.' }),
  waiting: msg({ message: 'Waiting', comment: 'A swarm work group whose members are waiting.' }),
  done: msg({ message: 'Done', comment: 'A swarm work group whose members finished their tasks.' }),
  stopped: msg({ message: 'Stopped', comment: 'A swarm work group whose members are stopped.' }),
}

function renderMessageText(text: string): ReactNode {
  const parts = text.split(MENTION_SPLIT_RE)
  return parts.map((part, index) => (
    index % 2 === 1
      ? <span key={index} className="swarm-post__mention">{part}</span>
      : <React.Fragment key={index}>{part}</React.Fragment>
  ))
}

function isLongPost(text: string): boolean {
  if (text.length > LONG_POST_CHARS) return true
  let lines = 1
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 && ++lines > LONG_POST_LINES) return true
  }
  return false
}

function SwarmMemberRow({ member }: { readonly member: AntigravitySwarmMember }): ReactNode {
  const { t } = useLingui()
  const [open, setOpen] = useState(false)
  const detailsId = useId()
  const buttonRef = useRef<HTMLButtonElement>(null)
  const hasDetails = Boolean(member.task || member.latestActivity || member.channels?.length)
  const stateLabel = i18n._(MEMBER_STATE_LABELS[member.state])
  const preview = member.task ?? member.latestActivity

  return <li className="swarm-member" data-member={member.name} data-state={member.state}
    onKeyDown={event => { if (open && event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); setOpen(false); buttonRef.current?.focus() } }}>
    <button ref={buttonRef} type="button" className="swarm-member__head tt-focusable" aria-expanded={hasDetails ? open : undefined}
      aria-controls={hasDetails && open ? detailsId : undefined} disabled={!hasDetails}
      onClick={() => { if (hasDetails) setOpen(current => !current) }}>
      <span className="swarm-dot" data-state={member.state} aria-hidden="true" />
      <span className="swarm-member__main">
        <span className="swarm-member__name-row">
          <span className="swarm-member__name">{member.name}</span>
          {member.role === 'coordinator' ? <span className="swarm-member__tag">{t({ message: 'Coordinator', comment: 'Role badge for the swarm coordinator.' })}</span> : null}
          {member.workspaceMode && member.workspaceMode !== 'inherit' ? <span className="swarm-member__tag">{member.workspaceMode}</span> : null}
        </span>
        {preview ? <span className="swarm-member__task" title={preview}>{preview}</span> : null}
        <span className="swarm-member__meta">
          {member.model ? <span>{member.model}</span> : null}
          {member.lastReadSeq !== undefined ? <span>{t({ message: `Read #${member.lastReadSeq}`, comment: 'Highest board sequence number this swarm member has read.' })}</span> : null}
          {member.channels?.length ? <span>{member.channels.map(ch => `#${ch}`).join(' ')}</span> : null}
        </span>
      </span>
      <span className="swarm-member__right" data-state={member.state}>
        <span>{stateLabel}</span>
        {hasDetails ? <ChevronRight size={12} aria-hidden="true" /> : null}
      </span>
    </button>
    {hasDetails && open ? <div className="swarm-member__details" id={detailsId}>
      {member.task ? <>
        <p className="swarm-member__detail-label">{t({ message: 'Task', comment: 'Heading for a swarm member task summary.' })}</p>
        <p className="swarm-member__detail-text">{member.task}</p>
      </> : null}
      {member.latestActivity ? <>
        <p className="swarm-member__detail-label">{member.latestActivitySeq ? t({ message: `Latest post (#${member.latestActivitySeq})`, comment: 'Heading for a swarm member latest board post.' }) : t`Latest post`}</p>
        <p className="swarm-member__detail-text">{member.latestActivity}</p>
      </> : null}
    </div> : null}
  </li>
}

function SwarmScreenshotTile({
  threadId,
  screenshot,
  bridge,
  store,
  onOpen,
}: {
  readonly threadId: string
  readonly screenshot: AntigravitySwarmScreenshot
  readonly bridge: AntigravitySwarmBridge | undefined
  readonly store: SwarmBoardStore
  readonly onOpen: (screenshot: AntigravitySwarmScreenshot, opener: HTMLButtonElement | null) => void
}): ReactNode {
  const { t } = useLingui()
  const buttonRef = useRef<HTMLButtonElement>(null)
  const state = useSwarmImage(store, threadId, screenshot.id, bridge, screenshot.available)
  const canOpen = screenshot.available && state.status !== 'missing'
  const caption = screenshot.caption || screenshot.fileName

  return <li className="swarm-shot" data-screenshot-id={screenshot.id}>
    <button ref={buttonRef} type="button" className="swarm-shot__button tt-focusable" disabled={!canOpen}
      aria-label={t({ message: `Preview screenshot: ${caption}`, comment: 'Button that opens a swarm timeline screenshot preview.' })}
      onClick={() => onOpen(screenshot, buttonRef.current)}>
      <div className="swarm-shot__frame">
        {state.status === 'ready' && state.image
          ? <img className="swarm-shot__img" src={state.image.dataUrl} alt={caption} />
          : <span className="swarm-shot__placeholder">
            {!screenshot.available || state.status === 'missing'
              ? t`Image unavailable`
              : state.status === 'error'
                ? t`Could not load image`
                : t`Loading…`}
          </span>}
      </div>
      <div className="swarm-shot__info">
        <p className="swarm-shot__caption" title={caption}>{caption}</p>
        <span className="swarm-shot__meta">@{screenshot.agent} · #{screenshot.seq}</span>
      </div>
    </button>
  </li>
}

function SwarmLightbox({
  threadId,
  screenshots,
  index,
  bridge,
  store,
  onIndex,
  onClose,
}: {
  readonly threadId: string
  readonly screenshots: readonly AntigravitySwarmScreenshot[]
  readonly index: number
  readonly bridge: AntigravitySwarmBridge | undefined
  readonly store: SwarmBoardStore
  readonly onIndex: (next: number) => void
  readonly onClose: () => void
}): ReactNode {
  const { t } = useLingui()
  const closeRef = useRef<HTMLButtonElement>(null)
  const current = screenshots[index]
  const state = useSwarmImage(store, threadId, current?.id ?? '', bridge, Boolean(current?.available))

  useEffect(() => { closeRef.current?.focus() }, [])

  if (!current) return null
  const total = screenshots.length
  const caption = current.caption || current.fileName
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return }
    if (event.key === 'ArrowLeft' && index > 0) { event.preventDefault(); onIndex(index - 1); return }
    if (event.key === 'ArrowRight' && index < total - 1) { event.preventDefault(); onIndex(index + 1) }
  }

  return <div className="swarm-lightbox" role="dialog" aria-modal="true" aria-label={t({ message: `Screenshot preview: ${caption}`, comment: 'Accessible label for swarm screenshot lightbox.' })} onKeyDown={onKeyDown}>
    <div className="swarm-lightbox__bar">
      <span className="swarm-lightbox__title" title={caption}>{caption}</span>
      <button type="button" className="files-icon tt-focusable" aria-label={t`Previous screenshot`} disabled={index <= 0} onClick={() => onIndex(index - 1)}>
        <ChevronLeft size={16} aria-hidden="true" />
      </button>
      <button type="button" className="files-icon tt-focusable" aria-label={t`Next screenshot`} disabled={index >= total - 1} onClick={() => onIndex(index + 1)}>
        <ChevronRight size={16} aria-hidden="true" />
      </button>
      <button ref={closeRef} type="button" className="files-icon tt-focusable" aria-label={t`Close preview`} onClick={onClose}>
        <X size={16} aria-hidden="true" />
      </button>
    </div>
    <div className="swarm-lightbox__stage">
      {state.status === 'ready' && state.image
        ? <img className="swarm-lightbox__img" src={state.image.dataUrl} alt={caption} />
        : <p role="status">{state.status === 'loading' ? t`Loading screenshot…` : t`Screenshot unavailable.`}</p>}
    </div>
    <div className="swarm-lightbox__foot">
      <span>@{current.agent} · #{current.seq}{current.time ? ` · ${current.time}` : ''}</span>
      <span>{index + 1} / {total}</span>
    </div>
  </div>
}

function SwarmBoardPost({ message }: { readonly message: AntigravitySwarmMessage }): ReactNode {
  const { t } = useLingui()
  const [expanded, setExpanded] = useState(false)
  const long = useMemo(() => isLongPost(message.text), [message.text])

  return <li className="swarm-post" data-seq={message.seq} data-agent={message.agent}>
    <header className="swarm-post__head">
      <span className="swarm-post__seq">#{message.seq}</span>
      <span className="swarm-post__agent">{message.agent}</span>
      {message.channel ? <span className="swarm-post__badge">#{message.channel}</span> : null}
      {message.kind === 'brief' ? <span className="swarm-post__badge">{t({ message: 'Brief', comment: 'Badge on a swarm coordinator worker brief post.' })}</span> : null}
      {message.isDone ? <span className="swarm-post__badge" data-tone="done">{t({ message: 'Done', comment: 'Badge on a swarm worker completion post.' })}</span> : null}
      {message.time ? <span className="swarm-post__time">{message.time}</span> : null}
    </header>
    <p className={long && !expanded ? 'swarm-post__body swarm-post__body--clamped' : 'swarm-post__body'}>
      {renderMessageText(message.text)}
    </p>
    {message.truncated ? <span className="swarm-section__meta">{t`Post was cut short to keep the board responsive.`}</span> : null}
    {long ? <button type="button" className="swarm-post__more tt-focusable" aria-expanded={expanded} onClick={() => setExpanded(current => !current)}>
      {expanded ? t`Show less` : t`Show full post`}
    </button> : null}
  </li>
}

export interface SwarmSurfaceProps {
  readonly threadId: string
  /** Optional signal (e.g. activity count or status) that triggers an immediate silent refresh. */
  readonly activitySignal?: string | undefined
  readonly bridge?: AntigravitySwarmBridge | undefined
  readonly store?: SwarmBoardStore
}

/**
 * Live read-only Swarm Board for an Antigravity thread's native `/swarm` (ADR-0223):
 * Overview (goal, work groups, live roster, timeline preview), chronological message board, and screenshot timeline.
 */
export function SwarmSurface({ threadId, activitySignal, bridge: providedBridge, store = swarmBoardStore }: SwarmSurfaceProps): ReactNode {
  const { t } = useLingui()
  const bridge = providedBridge ?? windowAntigravitySwarmBridge()
  const state = useSwarmBoard(store, threadId)
  const [tab, setTab] = useState<SwarmViewTab>('overview')
  const [memberFilter, setMemberFilter] = useState<string>('all')
  const [channelFilter, setChannelFilter] = useState<string>('all')
  const [doneOnly, setDoneOnly] = useState(false)
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)
  const lightboxReturnRef = useRef<HTMLButtonElement | null>(null)
  const tabBaseId = useId()

  // Reset local filters and lightbox when switching threads.
  useEffect(() => {
    setTab('overview')
    setMemberFilter('all')
    setChannelFilter('all')
    setDoneOnly(false)
    setLightboxIndex(null)
  }, [threadId])

  // Initial load on thread switch, plus periodic live polling while visible (backed off on refresh errors, SBB-2955-N3).
  useEffect(() => {
    void store.refresh(threadId, bridge)
  }, [store, threadId, bridge])

  const pollMs = state.error !== null ? ERROR_BACKOFF_POLL_MS : POLL_MS
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void store.refresh(threadId, bridge, { silent: true })
    }, pollMs)
    return () => clearInterval(timer)
  }, [store, threadId, bridge, pollMs])

  const prevSignal = useRef(activitySignal)
  useEffect(() => {
    if (prevSignal.current === activitySignal) return
    prevSignal.current = activitySignal
    void store.refresh(threadId, bridge, { silent: true })
  }, [store, threadId, bridge, activitySignal])

  const board: AntigravitySwarmBoard | null = state.board
  const hasSwarm = board !== null && board.source !== 'none'
  const screenshots = board?.screenshots ?? []
  const hasScreenshots = screenshots.length > 0

  useEffect(() => {
    if (tab === 'timeline' && !hasScreenshots) setTab('overview')
  }, [tab, hasScreenshots])

  const openLightbox = useCallback((shot: AntigravitySwarmScreenshot, opener: HTMLButtonElement | null): void => {
    const idx = screenshots.findIndex(item => item.id === shot.id)
    if (idx < 0) return
    lightboxReturnRef.current = opener
    setLightboxIndex(idx)
  }, [screenshots])

  const closeLightbox = useCallback((): void => {
    setLightboxIndex(null)
    requestAnimationFrame(() => lightboxReturnRef.current?.focus())
  }, [])

  const memberByName = useMemo(() => new Map((board?.members ?? []).map(member => [member.name, member])), [board?.members])
  const activeMembers = useMemo(() => (board?.members ?? []).filter(member => member.state !== 'killed'), [board?.members])
  const killedMembers = useMemo(() => (board?.members ?? []).filter(member => member.state === 'killed'), [board?.members])

  const filteredMessages = useMemo(() => {
    const list = board?.messages ?? []
    return list.filter(item => {
      if (memberFilter !== 'all' && item.agent !== memberFilter) return false
      if (channelFilter !== 'all' && (item.channel ?? 'main') !== channelFilter) return false
      if (doneOnly && !item.isDone && item.kind !== 'brief') return false
      return true
    })
  }, [board?.messages, memberFilter, channelFilter, doneOnly])

  const uniqueAgents = useMemo(() => [...new Set((board?.messages ?? []).map(item => item.agent))].sort(), [board?.messages])

  const tabs = useMemo<{ readonly id: SwarmViewTab; readonly label: string; readonly count?: number | undefined }[]>(() => [
    { id: 'overview', label: t({ message: 'Overview', comment: 'Swarm board Overview tab showing goal, groups, and roster.' }), count: board?.counts.total },
    { id: 'board', label: t({ message: 'Board', comment: 'Swarm board Messages tab showing the chronological message feed.' }), count: board?.totalMessages },
    ...(hasScreenshots ? [{ id: 'timeline' as const, label: t({ message: 'Timeline', comment: 'Swarm board Timeline tab showing worker screenshots.' }), count: screenshots.length }] : []),
  ], [t, board?.counts.total, board?.totalMessages, hasScreenshots, screenshots.length])

  const chromeTitle = hasSwarm ? (board.title ?? board.goal?.title ?? t`Swarm board`) : t`Swarm board`
  const chromeDetail = hasSwarm
    ? [
      board.counts.working > 0
        ? plural(board.counts.working, { one: '# working', other: '# working' })
        : board.counts.waiting > 0
          ? plural(board.counts.waiting, { one: '# waiting', other: '# waiting' })
          : plural(board.counts.total, { one: '# member', other: '# members' }),
      board.totalMessages > 0 ? plural(board.totalMessages, { one: '# post', other: '# posts' }) : null,
    ].filter(Boolean).join(' · ')
    : null

  const onTabKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>): void => {
    const nextIdx = event.key === 'ArrowRight' ? (index + 1) % tabs.length
      : event.key === 'ArrowLeft' ? (index - 1 + tabs.length) % tabs.length
        : event.key === 'Home' ? 0
          : event.key === 'End' ? tabs.length - 1
            : null
    if (nextIdx === null) return
    event.preventDefault()
    const next = tabs[nextIdx]!
    setTab(next.id)
    document.getElementById(`${tabBaseId}-tab-${next.id}`)?.focus()
  }

  return <div className="swarm-surface">
    <ToolsChrome title={chromeTitle} detail={chromeDetail}>
      <button type="button" className="files-icon tt-focusable" aria-label={t`Refresh swarm board`} title={t`Refresh`}
        data-busy={state.status === 'loading' || undefined}
        onClick={() => void store.refresh(threadId, bridge)}>
        <RefreshCw size={15} aria-hidden="true" />
      </button>
    </ToolsChrome>

    {hasSwarm ? <>
      <div className="swarm-subtabs" role="tablist" aria-label={t`Swarm board views`}>
        {tabs.map((item, index) => <button key={item.id} id={`${tabBaseId}-tab-${item.id}`} type="button" role="tab"
          className="swarm-subtabs__tab tt-focusable" aria-selected={tab === item.id} aria-controls={`${tabBaseId}-panel-${item.id}`}
          tabIndex={tab === item.id ? 0 : -1} onClick={() => setTab(item.id)} onKeyDown={event => onTabKeyDown(index, event)}>
          {item.id === 'overview' ? <Layers size={14} aria-hidden="true" /> : item.id === 'board' ? <MessageSquare size={14} aria-hidden="true" /> : <ImageIcon size={14} aria-hidden="true" />}
          <span>{item.label}</span>
          {item.count !== undefined && item.count > 0 ? <span className="swarm-subtabs__count">{shownCount(item.count)}</span> : null}
        </button>)}
        {board.source === 'acp' ? <span className="swarm-subtabs__source">{t`Live stream`}</span> : null}
      </div>

      <div className="swarm-scroll" id={`${tabBaseId}-panel-${tab}`} role="tabpanel" aria-labelledby={`${tabBaseId}-tab-${tab}`}>
        {tab === 'overview' ? <>
          {board.goal || board.counts.total > 0 ? <section className="swarm-goal" aria-label={t`Swarm goal`}>
            {board.goal ? <>
              <h3 className="swarm-goal__title">{board.goal.title}</h3>
              {board.goal.line ? <p className="swarm-goal__line">{board.goal.line}</p> : null}
            </> : null}
            {board.members.length > 0 ? <div className="swarm-strip" role="img"
              aria-label={t`${board.counts.working} working, ${board.counts.waiting} waiting, ${board.counts.stopped} stopped, ${board.counts.killed} killed`}>
              {board.members.map(member => <i key={member.name} data-state={member.state} />)}
            </div> : null}
            <p className="swarm-counts">
              <span className="swarm-counts__item"><span className="swarm-dot" data-state="working" aria-hidden="true" />{t`${shownCount(board.counts.working)} working`}</span>
              <span className="swarm-counts__item"><span className="swarm-dot" data-state="waiting" aria-hidden="true" />{t`${shownCount(board.counts.waiting)} waiting`}</span>
              {board.counts.stopped > 0 ? <span className="swarm-counts__item"><span className="swarm-dot" data-state="stopped" aria-hidden="true" />{t`${shownCount(board.counts.stopped)} stopped`}</span> : null}
              {board.counts.killed > 0 ? <span className="swarm-counts__item"><span className="swarm-dot" data-state="killed" aria-hidden="true" />{t`${shownCount(board.counts.killed)} killed`}</span> : null}
            </p>
          </section> : null}

          {board.groups.length > 0 ? <section className="swarm-section" aria-label={t`Work groups`}>
            <div className="swarm-section__head">
              <h3 className="swarm-section__title">{t`Work groups`}</h3>
              <span className="swarm-section__meta">{shownCount(board.groups.length)}</span>
            </div>
            <ul className="swarm-groups">
              {board.groups.map(group => <li key={group.id} className="swarm-group">
                <div className="swarm-group__top">
                  <span className="swarm-group__title" title={group.title}>{group.title}</span>
                  <span className="swarm-group__status" data-status={group.status}>
                    <span className="swarm-dot" data-state={group.status} aria-hidden="true" />
                    {i18n._(GROUP_STATUS_LABELS[group.status])}
                  </span>
                </div>
                {group.goal ? <p className="swarm-group__goal">{group.goal}</p> : null}
                {group.tasks.length > 0 ? <ul className="swarm-group__members" aria-label={t`Group members`}>
                  {group.tasks.map(taskName => {
                    const member = memberByName.get(taskName)
                    const memberState = member?.state ?? 'waiting'
                    return <li key={taskName} className="swarm-group__member" title={member?.task}>
                      <span className="swarm-dot" data-state={memberState} aria-hidden="true" />
                      <span>{taskName}</span>
                    </li>
                  })}
                </ul> : null}
              </li>)}
            </ul>
          </section> : null}

          <section className="swarm-section" aria-label={t`Swarm roster`}>
            <div className="swarm-section__head">
              <h3 className="swarm-section__title">{t`Members`}</h3>
              <span className="swarm-section__meta">{shownCount(activeMembers.length)}</span>
            </div>
            {activeMembers.length > 0
              ? <ul className="swarm-roster">{activeMembers.map(member => <SwarmMemberRow key={member.name} member={member} />)}</ul>
              : <p className="swarm-section__meta">{t`No active members right now.`}</p>}
            {killedMembers.length > 0 ? <details className="swarm-killed">
              <summary className="swarm-killed__summary tt-focusable">
                {plural(killedMembers.length, { one: 'Killed (#)', other: 'Killed (#)' })}
              </summary>
              <ul className="swarm-roster">{killedMembers.map(member => <SwarmMemberRow key={member.name} member={member} />)}</ul>
            </details> : null}
          </section>

          {hasScreenshots ? <section className="swarm-section" aria-label={t`Recent screenshots`}>
            <div className="swarm-section__head">
              <h3 className="swarm-section__title">{t`Screenshot timeline`}</h3>
              <button type="button" className="swarm-post__more tt-focusable" onClick={() => setTab('timeline')}>
                {plural(screenshots.length, { one: 'View # screenshot', other: 'View all #' })}
              </button>
            </div>
            <ul className="swarm-timeline">
              {screenshots.slice(-4).map(shot => <SwarmScreenshotTile key={shot.id} threadId={threadId} screenshot={shot} bridge={bridge} store={store} onOpen={openLightbox} />)}
            </ul>
          </section> : null}
        </> : null}

        {tab === 'board' ? <>
          <div className="swarm-filters">
            <select className="swarm-filter-select tt-focusable" aria-label={t`Filter board by member`} value={memberFilter} onChange={event => setMemberFilter(event.target.value)}>
              <option value="all">{t`All members`}</option>
              {uniqueAgents.map(agent => <option key={agent} value={agent}>@{agent}</option>)}
            </select>
            {board.channels.length > 1 ? <select className="swarm-filter-select tt-focusable" aria-label={t`Filter board by channel`} value={channelFilter} onChange={event => setChannelFilter(event.target.value)}>
              <option value="all">{t`All channels`}</option>
              {board.channels.map(ch => <option key={ch.name} value={ch.name}>#{ch.name}</option>)}
            </select> : null}
            <button type="button" className="swarm-filter-toggle tt-focusable" aria-pressed={doneOnly} onClick={() => setDoneOnly(current => !current)}>
              {t`Briefs & done`}
            </button>
          </div>
          {filteredMessages.length > 0
            ? <ol className="swarm-board" aria-label={t`Swarm message board`}>
              {filteredMessages.map(message => <SwarmBoardPost key={message.seq} message={message} />)}
            </ol>
            : <div className="swarm-empty" role="status">
              <MessageSquare size={22} aria-hidden="true" />
              <p>{board.messages.length > 0 ? t`No posts match these filters.` : t`No messages posted to the board yet.`}</p>
            </div>}
        </> : null}

        {tab === 'timeline' && hasScreenshots ? <ul className="swarm-timeline" aria-label={t`Swarm screenshot timeline`}>
          {screenshots.map(shot => <SwarmScreenshotTile key={shot.id} threadId={threadId} screenshot={shot} bridge={bridge} store={store} onOpen={openLightbox} />)}
        </ul> : null}
      </div>
    </> : state.status === 'error' ? <div className="swarm-empty" role="status">
      <Users size={24} aria-hidden="true" />
      <strong>{t`Could not load the swarm board.`}</strong>
      <p>{state.error}</p>
      <button type="button" className="files-link tt-focusable" onClick={() => void store.refresh(threadId, bridge)}>{t`Try again`}</button>
    </div> : state.status === 'loading' ? <div className="swarm-empty" role="status">
      <Users size={24} aria-hidden="true" />
      <p>{t`Loading swarm board…`}</p>
    </div> : <div className="swarm-empty" role="status">
      <Users size={24} aria-hidden="true" />
      <strong>{t`No swarm running in this thread yet.`}</strong>
      <p>{t`Start a swarm with /swarm to see its goal, workers, message board, and screenshot timeline here.`}</p>
    </div>}

    {lightboxIndex !== null && hasScreenshots ? <SwarmLightbox threadId={threadId} screenshots={screenshots} index={lightboxIndex}
      bridge={bridge} store={store} onIndex={setLightboxIndex} onClose={closeLightbox} /> : null}
  </div>
}
