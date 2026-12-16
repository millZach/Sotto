import React, { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import type { Element, ElementContent, Root } from 'hast'
import type { MessageDescriptor } from '@lingui/core'
import { Check, Copy, FileText, Image as ImageIcon, Play } from 'lucide-react'
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from 'react-markdown'
import { i18n } from '@lingui/core'
import { msg, ph, plural } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import remarkGfm from 'remark-gfm'
import { isImageAttachment, type AgentAttachmentReference } from '../../../shared/agents'
import { externalLinkSchema } from '../../../shared/externalLinks'
import { MermaidDiagram } from './diagrams/MermaidDiagram'
import { isFenceClosed } from '../../../shared/diagramSource'
import { useCopyImage, useTransientFlag, writeClipboard } from './richActions'
import { useAttachmentSource, type AttachmentOrigin } from './attachmentSources'
import { AttachmentViewer } from './AttachmentViewer'
import { isMarkdownPath, isProgramPath, withDriveFirst, withoutLinkLocation } from '../../../shared/files'
import { rememberLinkOpener } from '../tools/linkedFile'
import { LinkMenu, useWebLinkRouter, type LinkMenuItem, type WebLinkDestination, type WebLinkResult } from '../tools/webLinks'
import { highlighterNow, loadHighlighter, type Highlighter } from './codeHighlighter'
import { DiffBlock } from '../tools/DiffBlock'
import { leftToRight, shownWords, type LaterWords } from './interfaceWords'
import { useOwlFeature } from '../state/owlFeature'
import { useInterfaceLanguageState } from '../state/interfaceLanguage'
import { attachmentKind, AttachmentKindIcon, fileTypeLabel } from './attachmentKinds'
import { formatAttachmentSize } from '../../../shared/attachmentLabels'
import { runnableBlock, runnableInline } from '../../../shared/runnableCommand'
import { RunCommandContext, useRunCommand, type RunCommand } from '../tools/runCommand'
import { flipsBelow } from './ReplyQuoteButton'
import { rehypeSkillTokens, SkillToken } from './sentSkills'
import { remarkFileLinks } from './fileLinkSource'
import './rich-messages.css'
import './runCommand.css'

export type { AttachmentOrigin } from './attachmentSources'

/** Anything the Threads page can show for one attachment: a full reference, or the `{ id, name }` of a pending send. */
export type MessageAttachment = Pick<AgentAttachmentReference, 'id' | 'name'>
  & Partial<Pick<AgentAttachmentReference, 'mimeType' | 'sizeBytes' | 'preview'>>

export interface MessageContentProps {
  readonly text: string
  /** The provider is still writing this message. */
  readonly streaming?: boolean
  /** Opens a vetted absolute http:, https: or mailto: URL. Defaults to the surrounding link router: a thread's browser setting, else the system browser. */
  readonly onOpenLink?: (url: string) => Promise<LinkOpenResult> | LinkOpenResult
  /** An agent's reply: its commands offer Run when the surrounding thread pane can run them (ADR-0139). */
  readonly commands?: boolean
  /** A message the user sent: a skill it names shows as the pill the composer drew (`SentSkillsContext`). */
  readonly skills?: boolean
}

export interface AttachmentPreviewsProps {
  readonly attachments: readonly MessageAttachment[]
  /** One provider limit or unsupported note, shown under the attachments. */
  readonly notice?: string
  /** The submitted message these belong to; without it only a draft's own bytes can be drawn. */
  readonly origin?: AttachmentOrigin | undefined
}

export type LinkOpenResult = Readonly<{ ok: boolean }>

/** Code longer than this is shown without highlighting so a huge paste cannot stall the transcript. */
export const MAX_HIGHLIGHTED_CODE_LENGTH = 20_000
const LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])
// Bidirectional overrides can make "gpj.exe" read as "exe.jpg".
const BIDI_CONTROLS = /\p{Bidi_Control}/gu

/** An absolute http, https or mailto URL the main process will open, or null. */
export function safeLinkUrl(raw: string | undefined): string | null {
  const value = raw?.trim() ?? ''
  if (!/^(?:https?|mailto):/iu.test(value)) return null
  try {
    const url = new URL(value)
    if (!LINK_PROTOCOLS.has(url.protocol)) return null
    return externalLinkSchema.safeParse(value).success && externalLinkSchema.safeParse(url.href).success ? url.href : null
  } catch { return null }
}

/**
 * The path a link names when it is a file rather than a web page: a `file:` URL, an absolute path, a `~/` path or one
 * relative to the thread's folder. Never a network share. Null otherwise. Main drops a trailing `:12` or `#L12` if the
 * path as written is not found.
 */
export function localFilePath(raw: string | undefined): string | null {
  let value = raw?.trim() ?? ''
  if (!value || value.length > 4096 || value.startsWith('#')) return null
  if (/^file:/iu.test(value)) {
    try {
      const url = new URL(value)
      if (url.host && url.host !== 'localhost') return null
      value = url.pathname
    } catch { return null }
  }
  try { value = decodeURIComponent(value) } catch { /* Kept as written: a literal % in a file name. */ }
  // file:///C:/Users and Codex's </D:/Projects/notes.md> both lead with a slash; Windows wants the drive first.
  value = withDriveFirst(value)
  // A network share or device path (\\host, //host, \\?\) would reach the network.
  if (/^[\\/]{2}/u.test(value)) return null
  // Any other scheme (http:, javascript:, vscode:) is not a file here; a Windows drive letter is, and so is a file named
  // `notes.md:12`, which main looks up as written first.
  if (/^[a-z][a-z0-9+.-]*:(?!\d)/iu.test(value) && !/^[a-z]:[\\/]/iu.test(value)) return null
  // eslint-disable-next-line no-control-regex -- File paths must reject NUL and control bytes.
  return value && !/[\x00-\x1f\x7f]/u.test(value) && !/\p{Bidi_Control}/u.test(value) ? value : null
}

/** A file's own name from a path a link wrote, without a trailing line or heading. */
const fileNameOf = (path: string): string => { const bare = withoutLinkLocation(path).replace(/[\\/]+$/u, ''); return bare.slice(Math.max(bare.lastIndexOf('/'), bare.lastIndexOf('\\')) + 1) || path }

/** The file manager by its own name on each platform: File Explorer first, Finder on a Mac, the file manager on Linux. */
const fileManager = (): string => {
  const platform = (window.sotto as { platform?: string } | undefined)?.platform
  return platform === 'darwin' ? 'Finder' : platform === 'linux'
    ? i18n._(msg({ message: 'the file manager', comment: 'Linux: what shows a file in its folder. Read inside "Show in {manager}: {file}".' }))
    : i18n._(msg({ message: 'File Explorer', comment: 'Windows\' own name for its file manager, as Windows shows it in this language.' }))
}

function linkLabel(url: string): string {
  return url.startsWith('mailto:') ? url.slice('mailto:'.length).split('?')[0]! : new URL(url).host
}

async function openWithBridge(url: string): Promise<LinkOpenResult> {
  const open = window.sotto?.openExternalLink
  return open ? open(url) : { ok: false }
}

export { formatAttachmentSize }

export function attachmentTypeLabel(mimeType: string | undefined): string | null {
  if (!mimeType) return null
  const subtype = mimeType.split(';')[0]!.split('/')[1] ?? ''
  const label = subtype.replace(/^(?:x-|vnd\.)/u, '').split(/[+.]/u)[0]!.replace(/[^a-z0-9-]/giu, '').slice(0, 12).toUpperCase()
  return label || i18n._(msg({ message: 'File', comment: 'An attachment\'s type when its file type has no short name.' }))
}

interface LinkActions {
  readonly open: (url: string, destination?: WebLinkDestination) => void
  readonly menu: (url: string, anchor: HTMLElement, at: { x: number; y: number }) => void
  /** Shows a linked file in its folder, when this message is in a thread that can. */
  readonly reveal?: ((path: string) => void) | undefined
  /** Opens a Markdown file in the side panel (ADR-0120, November 3 amendment); absent where that is not on or not possible. */
  readonly markdown?: ((path: string, opener: HTMLElement) => void) | undefined
  /**
   * A press on a link to any other file (ADR-0120, November 12 amendment): opened in its own app on this computer, or
   * shown in its folder when it is a program, and shown in Files when it is on a paired host. Absent with `reveal`.
   */
  readonly file?: ((path: string, opener: HTMLElement) => void) | undefined
  /** Whether a link's file is on a paired host, which words what a press does. */
  readonly onHost?: ((path: string) => boolean) | undefined
  /** Shows a file on a paired host in Files and saves it to this computer. */
  readonly download?: ((path: string, opener: HTMLElement) => void) | undefined
  readonly fileMenu?: ((path: string, anchor: HTMLElement, at: { x: number; y: number }) => void) | undefined
}
const LinkContext = createContext<LinkActions>({ open: () => undefined, menu: () => undefined })
/** The Markdown being rendered, so a fenced diagram can tell whether its closing fence has arrived. */
const MarkdownSourceContext = createContext<{ text: string; streaming: boolean }>({ text: '', streaming: false })

function hastText(node: ElementContent | Element | undefined): string {
  if (!node) return ''
  if (node.type === 'text') return node.value
  return 'children' in node ? node.children.map(child => hastText(child as ElementContent)).join('') : ''
}

function hastToReact(nodes: readonly ElementContent[], prefix = 'h'): ReactNode[] {
  return nodes.map((node, index) => {
    if (node.type === 'text') return node.value
    if (node.type !== 'element') return null
    const className = Array.isArray(node.properties.className) ? node.properties.className.join(' ') : undefined
    return <span key={`${prefix}${index}`} className={className}>{hastToReact(node.children, `${prefix}${index}-`)}</span>
  })
}

function highlight(code: string, language: string | undefined, highlighter: Highlighter | null): ReactNode {
  if (!highlighter || !language || code.length > MAX_HIGHLIGHTED_CODE_LENGTH || !highlighter.registered(language)) return code
  try {
    const tree: Root = highlighter.highlight(language, code)
    return hastToReact(tree.children as ElementContent[])
  } catch { return code }
}

/**
 * A code block that shows only part of its body, the rest still on the thread's host (ADR-0025, October 18 amendment):
 * which end it keeps, the line that marks where the rest goes, and what its bar says meanwhile. Copy waits for the rest.
 */
export interface CodeBlockCut { readonly keep: 'start' | 'end'; readonly line: string; readonly status: ReactNode }

type RunState = 'idle' | 'starting' | 'ran'

/**
 * One Run control's state: idle, starting while the shell is created, then ran once main has typed the command.
 * A shell that could not start goes back to idle; the drawer's notice says why. There is no pass or fail per command:
 * a terminal reports only its shell's exit.
 */
function useRunState(run: RunCommand | undefined, command: string | null): [RunState, () => void] {
  const [state, setState] = useState<RunState>('idle')
  const live = useRef(true)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  const press = useCallback(() => {
    if (!run || command === null || state === 'starting') return
    setState('starting')
    void run(command).catch(() => false).then(started => { if (live.current) setState(started ? 'ran' : 'idle') })
  }, [run, command, state])
  return [state, press]
}

/** What each Run control says in each state: the inline button's words (its name adds the command), and a block's. */
const COMMAND_NOTE = '{command} is a shell command from the reply, shown as written.'
const RUN_LABEL: Readonly<Record<RunState, { readonly text: MessageDescriptor; readonly name: MessageDescriptor }>> = {
  idle: { text: msg`Run in terminal`, name: msg({ message: 'Run in terminal: {command}', comment: COMMAND_NOTE }) },
  starting: { text: msg`Starting…`, name: msg({ message: 'Starting…: {command}', comment: COMMAND_NOTE }) },
  ran: { text: msg`Run again`, name: msg({ message: 'Run again: {command}', comment: COMMAND_NOTE }) },
}
const BLOCK_RUN: Readonly<Record<RunState, { readonly text: MessageDescriptor; readonly name: MessageDescriptor; readonly icon: ReactNode }>> = {
  idle: { text: msg({ message: 'Run', comment: 'Runs a code block\'s shell command in a new terminal.' }), name: msg`Run in terminal`, icon: <Play size={13} aria-hidden="true" /> },
  starting: { text: msg`Starting…`, name: msg`Starting in terminal…`, icon: <span className="run-command__spinner" aria-hidden="true" /> },
  ran: { text: msg`Run again`, name: msg`Run again in terminal`, icon: <Check size={14} aria-hidden="true" /> },
}

/** The element whose edges cut off what overflows it: the transcript's scroller, or a table that scrolls sideways. */
function clippingAncestor(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node)
    if (/auto|scroll|hidden|clip/u.test(`${style.overflowX} ${style.overflowY}`)) return node
  }
  return null
}

/**
 * Which sides of a code block hold lines cut off by its edge: `end`, `start`, both, or none. A pixel of slack keeps a
 * line that ends at the edge, or a fractional width, from reading as more.
 */
export function sidewaysMore(scrollLeft: number, scrollWidth: number, clientWidth: number): string | undefined {
  const hidden = scrollWidth - clientWidth
  if (hidden <= 1) return undefined
  const sides = [scrollLeft > 1 ? 'start' : '', scrollLeft < hidden - 1 ? 'end' : ''].filter(Boolean)
  return sides.length ? sides.join(' ') : undefined
}

function markSidewaysMore(pre: HTMLElement): void {
  const more = sidewaysMore(Math.abs(pre.scrollLeft), pre.scrollWidth, pre.clientWidth)
  const holder = pre.parentElement
  if (!holder) return
  if (more === undefined) delete holder.dataset.more
  else if (holder.dataset.more !== more) holder.dataset.more = more
}

/** The gap between the command's chip and its Run button, as in the prototype. */
const RUN_GAP_PX = 7

/**
 * Inline code that reads as a command: Run floats above its start on pointing or keyboard focus, covering none of it,
 * or below it when the transcript's top or a table's edge would cut it off, as Add to prompt does.
 */
function RunnableInline({ command, run, children }: { readonly command: string; readonly run: RunCommand; readonly children?: ReactNode }): ReactNode {
  const [state, press] = useRunState(run, command)
  const { i18n } = useLingui()
  const [below, setBelow] = useState(false)
  const root = useRef<HTMLSpanElement>(null)
  const place = (): void => {
    const element = root.current, chip = element?.querySelector('code'), button = element?.querySelector<HTMLElement>('.run-command__button')
    if (!element || !chip || !button) return
    const frame = clippingAncestor(element)
    setBelow(flipsBelow(chip.getBoundingClientRect().top, button.offsetHeight, frame ? frame.getBoundingClientRect().top : 0, RUN_GAP_PX))
  }
  return <span ref={root} className="run-command" data-state={state} data-place={below ? 'below' : undefined} onPointerEnter={place} onFocus={place}>
    <span className="run-command__anchor"><button type="button" className="run-command__button tt-focusable" aria-label={i18n._({ ...RUN_LABEL[state].name, values: { command } })}
      aria-disabled={state === 'starting' || undefined} onClick={press}>
      {state === 'starting' ? <span className="run-command__spinner" aria-hidden="true" /> : <Play size={11} aria-hidden="true" />}<span>{i18n._(RUN_LABEL[state].text)}</span>
    </button></span>
    <code>{children}</code>
    {state === 'ran' ? <span className="run-command__ran" aria-hidden="true"><Check size={12} /></span> : null}
  </span>
}

export const CodeBlock = memo(function CodeBlock({ code, language, cut, anchorEnd = false, run, writing = false, lines }: {
  code: string; language: string | undefined
  /** Draws only the code's first lines, as a step's long output does until a press shows the rest; Copy still takes it whole. */
  readonly lines?: number | undefined
  readonly cut?: CodeBlockCut | undefined
  /** The reply is still writing this block: its fence has not closed, so its last line carries the reply's caret. */
  readonly writing?: boolean | undefined
  /** Offers Run beside Copy when the block holds shell input (ADR-0139). */
  readonly run?: RunCommand | undefined
  /** Opens scrolled to its end, and keeps the same lines in view as the code above them grows, as command output does. */
  readonly anchorEnd?: boolean | undefined
}) {
  // The flag holds what happened, and its words are read when shown, in the interface language.
  const [outcome, showOutcome] = useTransientFlag<'copied' | 'failed'>()
  const [highlighter, setHighlighter] = useState(highlighterNow)
  const scroll = useRef<HTMLPreElement>(null)
  /** How far the reader is from the end, kept so the whole body lands with the same lines in view. */
  const fromEnd = useRef(0)
  useEffect(() => {
    if (highlighter !== null || !language || code.length > MAX_HIGHLIGHTED_CODE_LENGTH) return
    let live = true
    void loadHighlighter().then(loaded => { if (live) setHighlighter(loaded) }, () => undefined)
    return () => { live = false }
  }, [highlighter, language, code])
  useLayoutEffect(() => {
    const pre = scroll.current
    if (anchorEnd && pre) pre.scrollTop = Math.max(0, pre.scrollHeight - pre.clientHeight - fromEnd.current)
  }, [anchorEnd, code, cut?.keep])
  const drawnCode = useMemo(() => lines === undefined ? code : code.split('\n').slice(0, lines).join('\n'), [code, lines])
  const highlighted = useMemo(() => highlight(drawnCode, language, highlighter), [drawnCode, language, highlighter])
  // Lines that run past the block's edge fade there, so a reader sees there is more; the attribute is written on the
  // element, so scrolling sideways draws nothing again in React.
  useLayoutEffect(() => {
    const pre = scroll.current
    if (!pre) return
    const mark = (): void => markSidewaysMore(pre)
    mark()
    pre.addEventListener('scroll', mark, { passive: true })
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(mark)
    resize?.observe(pre)
    return () => { pre.removeEventListener('scroll', mark); resize?.disconnect() }
  }, [highlighted, cut?.keep])
  const command = run && !cut ? runnableBlock(code, language) : null
  const [runState, pressRun] = useRunState(run, command)
  const { i18n, t } = useLingui()
  const label = language ? language.slice(0, 24) : t({ message: 'Code', comment: 'A code block\'s label when it names no language.' })
  const copied = outcome === 'copied'
  const feedback = outcome === null ? null : copied ? t`Copied` : t`Copy failed`
  const copy = (): void => { if (!cut) void writeClipboard(code).then(() => showOutcome('copied'), () => showOutcome('failed')) }
  const marker = cut ? <span className="activity-body__cut">{cut.line}</span> : null
  return <div className="rich-code" data-language={language} data-cut={cut?.keep} data-writing={writing || undefined}>
    <div className="rich-code__bar">
      <span className="rich-code__language">{label}</span>
      <span className="rich-code__status" role="status" aria-live="polite">{feedback || cut?.status}</span>
      {command !== null ? <button type="button" className="rich-code__run tt-focusable" data-state={runState} aria-disabled={runState === 'starting' || undefined}
        aria-label={i18n._(BLOCK_RUN[runState].name)} title={t`Run in a new terminal drawer shell`} onClick={pressRun}>
        {BLOCK_RUN[runState].icon}<span>{i18n._(BLOCK_RUN[runState].text)}</span>
      </button> : null}
      <button type="button" className="rich-code__copy tt-focusable" data-copied={copied || undefined} aria-disabled={cut ? true : undefined}
        aria-label={language === 'output'
          // What an opened step printed, in its well beside the command's own Copy, so the name says which it copies.
          ? cut ? t({ message: 'Copy the output, once the rest arrives', comment: 'Copies what an opened step printed, once all of it has arrived.' })
            : t({ message: 'Copy the output', comment: 'The accessible name of the button that copies what an opened step printed.' })
          : cut
            ? language ? t({ message: `Copy ${label} code, once the rest arrives`, comment: '{label} is the code\'s language, such as TypeScript.' }) : t`Copy code, once the rest arrives`
            : language ? t({ message: `Copy ${label} code`, comment: '{label} is the code\'s language, such as TypeScript.' }) : t`Copy code`}
        title={cut ? t`Copy works once the rest arrives` : t`Copy code`} onClick={copy}>
        {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
      </button>
    </div>
    <div className="rich-code__body">
      <pre ref={scroll} className="rich-code__scroll" tabIndex={0} aria-label={t({ message: `${label} code block`, comment: '{label} is the code\'s language, such as TypeScript, or the word "Code".' })}
        onScroll={anchorEnd ? event => { const pre = event.currentTarget; fromEnd.current = pre.scrollHeight - pre.clientHeight - pre.scrollTop } : undefined}>
        <code className={language ? `hljs language-${language}` : 'hljs'}>{cut?.keep === 'end' ? <>{marker}{'\n'}</> : null}{highlighted}{cut?.keep === 'start' ? <>{'\n'}{marker}</> : null}</code>
      </pre>
    </div>
  </div>
})

function DiagramBlock({ source, start, end }: { source: string; start: number | undefined; end: number | undefined }): ReactNode {
  const { text, streaming } = useContext(MarkdownSourceContext)
  // A finished message draws whatever it holds; a streaming one waits for the closing fence.
  const complete = !streaming || (start !== undefined && end !== undefined && isFenceClosed(text.slice(start, end)))
  return <MermaidDiagram source={source} complete={complete} />
}

/** A fenced block in Markdown. Run waits for the closing fence, so a block still being written never runs half a command. */
function MarkdownCodeBlock({ source, language, start, end }: { source: string; language: string | undefined; start: number | undefined; end: number | undefined }): ReactNode {
  const run = useRunCommand()
  const { text, streaming } = useContext(MarkdownSourceContext)
  const complete = !streaming || (start !== undefined && end !== undefined && isFenceClosed(text.slice(start, end)))
  // A finished diff is drawn the way Changes draws one. Until its fence closes it stays text, so a chunk reads nothing.
  if (language === 'diff' && complete) return <DiffBlock diff={source} />
  return <CodeBlock code={source} language={language} run={complete ? run : undefined} writing={!complete} />
}

/** What a link to a Markdown file does: a press opens it in the side panel, and its menu offers the folder and the path. */
function markdownLinkProps(file: string, { markdown, fileMenu }: LinkActions, label: string) {
  return fileLinkProps(file, markdown, fileMenu, label, label)
}

/** What a link to a file does: a press, or Enter, does `press`, and a right-click, Shift+F10 or the menu key opens its menu. */
function fileLinkProps(file: string, press: ((path: string, opener: HTMLElement) => void) | undefined, fileMenu: LinkActions['fileMenu'], title: string, label: string) {
  const beside = (element: HTMLElement): { x: number; y: number } => { const rect = element.getBoundingClientRect(); return { x: rect.left, y: rect.bottom + 4 } }
  return {
    title, 'aria-label': label,
    onClick: (event: MouseEvent<HTMLElement>) => press?.(file, event.currentTarget),
    onAuxClick: (event: MouseEvent<HTMLElement>) => event.preventDefault(),
    onContextMenu: (event: MouseEvent<HTMLElement>) => {
      event.preventDefault()
      // A keyboard-invoked context menu reports no pointer position, so it opens beside the link.
      fileMenu?.(file, event.currentTarget, event.clientX === 0 && event.clientY === 0 ? beside(event.currentTarget) : { x: event.clientX, y: event.clientY })
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key === 'Enter') { event.preventDefault(); press?.(file, event.currentTarget) }
      else if ((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu') { event.preventDefault(); fileMenu?.(file, event.currentTarget, beside(event.currentTarget)) }
    },
  }
}

/**
 * What a press on a link to a file other than a side-panel Markdown file does, in the link's own words: shown in Files
 * for a file on a paired host, shown in its folder for a program, which is never opened, and opened otherwise.
 */
function useFileLinkProps(file: string | null, actions: LinkActions) {
  const { t } = useLingui()
  if (file === null || !actions.reveal) return null
  const { reveal } = actions
  const manager = fileManager()
  const press = actions.file ?? ((path: string) => reveal(path))
  if (actions.file && actions.onHost?.(file)) {
    const label = t({ message: `Show ${ph({ file: leftToRight(file) })} in Files`, comment: '{file} is a path to a file on another computer. Files is the Tools surface.' })
    return fileLinkProps(file, press, actions.fileMenu, label, label)
  }
  if (actions.file && !isProgramPath(file)) {
    const label = t({ message: `Open ${ph({ file: leftToRight(file) })}`, comment: '{file} is a path. A press opens the file in its own app, or the folder.' })
    return fileLinkProps(file, press, actions.fileMenu, label, label)
  }
  return fileLinkProps(file, press, actions.fileMenu, t({ message: `Show in ${manager}: ${ph({ file: leftToRight(file) })}`, comment: '{manager} is File Explorer, Finder or the file manager; {file} is a path.' }),
    t({ message: `Show ${ph({ file: leftToRight(file) })} in ${manager}`, comment: '{manager} is File Explorer, Finder or the file manager; {file} is a path.' }))
}

/** Inline code that names a Markdown file by a relative path: `README.md`, `docs/plan.md:12`. Spaces and shell characters make it something else. */
const MARKDOWN_CODE_PATH = /^[^\s`'"<>|*?;&$()]+\.(?:md|markdown|mdown)(?::\d+(?:[:-]\d+)?|#L\d+\S*)?$/iu

function MarkdownLink({ href, title, children }: { href?: string | undefined; title?: string | undefined; children?: ReactNode }): ReactNode {
  const { t } = useLingui()
  const actions = useContext(LinkContext)
  const { open, menu, reveal, markdown } = actions
  const url = safeLinkUrl(href)
  const file = !url && (reveal || markdown) ? localFilePath(href) : null
  const fileProps = useFileLinkProps(file, actions)
  // No href here either: the side panel reads the file, and the window never navigates to it.
  if (file && markdown && isMarkdownPath(file)) return <a className="rich-link tt-focusable" role="link" tabIndex={0} {...markdownLinkProps(file, actions, t({ message: `Open ${ph({ file: leftToRight(file) })} in the side panel`, comment: '{file} is a path to a Markdown file.' }))}>{children}</a>
  // No href: a file path never becomes something the window could navigate to.
  if (fileProps) return <a className="rich-link tt-focusable" role="link" tabIndex={0} {...fileProps}>{children}</a>
  // The reason is read with the text, not only on hover, so keyboard and screen reader users get it too.
  if (!url) return <span className="rich-link rich-link--inert" title={href ? t`Not a web link: ${href}` : undefined}>{children}{href ? <span className="tt-visually-hidden">{' '}{t`(link not opened: not a web address)`}</span> : null}</span>
  return <a className="rich-link tt-focusable" href={url} rel="noopener noreferrer" target="_blank" title={title || url}
    onClick={event => { event.preventDefault(); open(url) }}
    onAuxClick={event => event.preventDefault()}
    onContextMenu={event => {
      event.preventDefault()
      // A keyboard-invoked context menu reports no pointer position, so it opens beside the link.
      const rect = event.currentTarget.getBoundingClientRect()
      menu(url, event.currentTarget, event.clientX === 0 && event.clientY === 0 ? { x: rect.left, y: rect.bottom + 4 } : { x: event.clientX, y: event.clientY })
    }}
    onKeyDown={event => {
      if (!(event.key === 'F10' && event.shiftKey) && event.key !== 'ContextMenu') return
      event.preventDefault()
      const rect = event.currentTarget.getBoundingClientRect()
      menu(url, event.currentTarget, { x: rect.left, y: rect.bottom + 4 })
    }}>{children}</a>
}

function BlockedImage({ src, alt }: { src?: string | undefined; alt?: string | undefined }): ReactNode {
  const { t } = useLingui()
  const url = safeLinkUrl(src)
  const host = url && !url.startsWith('mailto:') ? new URL(url).host : null
  return <span className="rich-image-blocked" role="img" aria-label={alt ? t`Image not loaded: ${alt}` : t`Image not loaded`}>
    <ImageIcon size={14} aria-hidden="true" /><span>{alt || t`Image`}</span><small>{host ? t`not loaded from ${host}` : t({ message: 'not loaded', comment: 'Under an image an agent linked, which Sotto does not load.' })}</small>
  </span>
}

const heading = (level: 3 | 4 | 5 | 6, rank: number) => function Heading({ children }: { children?: ReactNode }) {
  const Tag = `h${level}` as const
  return <Tag className={`rich-heading rich-heading--${rank}`}>{children}</Tag>
}

// Inline code inside a link stays plain, so a press does one thing.
const InsideLink = createContext(false)

/**
 * Inline code that is a whole home, drive or absolute path shows that file when pressed, as a file link does. A
 * `/`-rooted path needs two parts, so a slash command such as `/review` stays code. Otherwise a span that reads as a
 * shell command offers Run (ADR-0139); a lone path stays a file link, so a press still does one thing.
 */
function InlineCode({ node, children }: { node?: Element | undefined; children?: ReactNode }): ReactNode {
  const actions = useContext(LinkContext)
  const { reveal, markdown } = actions
  const run = useRunCommand()
  const insideLink = useContext(InsideLink)
  const text = typeof children === 'string' ? children.trim() : ''
  const file = !insideLink && (reveal && /^(?:~[\\/]|\/[^/\s]+\/|[a-z]:[\\/])\S*$/iu.test(text) || markdown && MARKDOWN_CODE_PATH.test(text)) ? localFilePath(text) : null
  const { t } = useLingui()
  const fileProps = useFileLinkProps(file, actions)
  // What runs is the span's own text, the same characters the reply shows.
  const command = !file && run && !insideLink ? runnableInline(hastText(node)) : null
  if (run && command !== null) return <RunnableInline command={command} run={run}>{children}</RunnableInline>
  if (file && markdown && isMarkdownPath(file)) return <code className="rich-link tt-focusable" role="link" tabIndex={0} {...markdownLinkProps(file, actions, t({ message: `Open ${ph({ file: leftToRight(file) })} in the side panel`, comment: '{file} is a path to a Markdown file.' }))}>{children}</code>
  if (!fileProps) return <code>{children}</code>
  return <code className="rich-link tt-focusable" role="link" tabIndex={0} {...fileProps}>{children}</code>
}

// Every URL-bearing element is rendered by a component below, which vets it before it reaches the DOM.
const urlTransform: UrlTransform = (url, key, node) =>
  (node.tagName === 'a' && key === 'href') || (node.tagName === 'img' && key === 'src') ? url : defaultUrlTransform(url)

const components: Components = {
  a: ({ href, title, children }) => <InsideLink.Provider value={true}><MarkdownLink href={href} title={title}>{children}</MarkdownLink></InsideLink.Provider>,
  // Also called for a fenced block's own <code>, which `pre` below then ignores: that text always ends in the newline
  // Markdown adds to fenced code, so `runnableInline` refuses it and only inline spans offer Run.
  code: ({ node, children }) => <InlineCode node={node}>{children}</InlineCode>,
  img: ({ src, alt }) => <BlockedImage src={typeof src === 'string' ? src : undefined} alt={alt} />,
  pre: ({ node }) => {
    const code = node?.children.find((child): child is Element => child.type === 'element' && child.tagName === 'code')
    const classes = Array.isArray(code?.properties.className) ? code.properties.className.map(String) : []
    const language = classes.find(name => name.startsWith('language-'))?.slice('language-'.length)
    const source = hastText(code).replace(/\n$/u, '')
    if (language?.toLowerCase() === 'mermaid') return <DiagramBlock source={source} start={node?.position?.start.offset} end={node?.position?.end.offset} />
    return <MarkdownCodeBlock source={source} language={language} start={node?.position?.start.offset} end={node?.position?.end.offset} />
  },
  table: ({ children }) => <div className="rich-table tt-focusable" role="region" aria-label={i18n._(msg`Table`)} tabIndex={0}><table>{children}</table></div>,
  input: ({ type, checked }) => type === 'checkbox'
    ? <input className="rich-task" type="checkbox" checked={checked === true} disabled readOnly aria-label={checked
      ? i18n._(msg({ message: 'Done', context: 'ticked task', comment: 'A ticked task in a Markdown task list.' }))
      : i18n._(msg({ message: 'Not done', comment: 'An unticked task in a Markdown task list.' }))} />
    : null,
  h1: heading(3, 1), h2: heading(4, 2), h3: heading(5, 3), h4: heading(6, 4), h5: heading(6, 5), h6: heading(6, 6),
  span: ({ node, ...props }) => typeof node?.properties.dataSkillToken === 'string' ? <SkillToken token={node.properties.dataSkillToken}>{props.children}</SkillToken> : <span {...props} />,
}
const remarkPlugins = [remarkGfm, remarkFileLinks]
const skillPlugins = [rehypeSkillTokens]

function isTrimWhitespaceCode(code: number): boolean {
  if (code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0b || code === 0x0c) return true
  if (code < 0x80) return false
  return code === 0xa0
    || code === 0xfeff
    || code === 0x1680
    || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028
    || code === 0x2029
    || code === 0x202f
    || code === 0x205f
    || code === 0x3000
}

function isBlankSlice(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (!isTrimWhitespaceCode(text.charCodeAt(i))) return false
  }
  return true
}

function isIuWordCode(code: number): boolean {
  return (code >= 0x30 && code <= 0x39)
    || (code >= 0x41 && code <= 0x5a)
    || (code >= 0x61 && code <= 0x7a)
    || code === 0x5f
    || code === 0x017f
    || code === 0x212a
}

function matchesTagAt(text: string, start: number, end: number, tag: string): boolean {
  const tagLen = tag.length
  if (start + tagLen > end) return false
  for (let i = 0; i < tagLen; i++) {
    let c = text.charCodeAt(start + i)
    if (c >= 0x41 && c <= 0x5a) c += 32
    else if (c === 0x017f) c = 0x73
    if (c !== tag.charCodeAt(i)) return false
  }
  return start + tagLen === end || !isIuWordCode(text.charCodeAt(start + tagLen))
}

// Link and footnote definitions are resolved from anywhere in the message, and these HTML blocks run
// on past blank lines, so a message holding one is never split:
// matches `^ {0,3}(?:\[[^\]]*\]:|<(?:script|pre|style|textarea)\b|<!|<\?)` (case-insensitive, Unicode).
function isWholeMessageOnlyLine(text: string, start: number, end: number): boolean {
  let p = start
  const maxIndent = start + 3 < end ? start + 3 : end
  while (p < maxIndent && text.charCodeAt(p) === 0x20) p++
  if (p >= end) return false
  const first = text.charCodeAt(p)
  if (first === 0x5b) {
    for (let i = p + 1; i < end; i++) {
      if (text.charCodeAt(i) === 0x5d) return i + 1 < end && text.charCodeAt(i + 1) === 0x3a
    }
    return false
  }
  if (first !== 0x3c || p + 1 >= end) return false
  const second = text.charCodeAt(p + 1)
  if (second === 0x21 || second === 0x3f) return true
  return matchesTagAt(text, p + 1, end, 'script')
    || matchesTagAt(text, p + 1, end, 'pre')
    || matchesTagAt(text, p + 1, end, 'style')
    || matchesTagAt(text, p + 1, end, 'textarea')
}

// A block that opens with one of these can still be claimed by whatever precedes the blank line
// above it — list continuation, a loose list item, a lazy blockquote, indented code, a setext rule
// or an HTML block — so the two sides would not parse the same apart as together:
// matches `^(?:[ \t]|[-*+>=]|\d{1,9}[.)]|\[|<)`.
function isClaimableBlockStart(text: string, start: number, end: number): boolean {
  if (start >= end) return false
  const first = text.charCodeAt(start)
  if (first === 0x20 || first === 0x09 || first === 0x2d || first === 0x2a || first === 0x2b
    || first === 0x3e || first === 0x3d || first === 0x5b || first === 0x3c) return true
  if (first < 0x30 || first > 0x39) return false
  let p = start + 1
  const maxDigits = start + 9 < end ? start + 9 : end
  while (p < maxDigits) {
    const c = text.charCodeAt(p)
    if (c < 0x30 || c > 0x39) break
    p++
  }
  if (p >= end) return false
  const delim = text.charCodeAt(p)
  return delim === 0x2e || delim === 0x29
}

// Matches `^ {0,3}(`{3,}|~{3,})[ \t]*$` against the currently open fence character and length.
function isClosingFenceLine(text: string, start: number, end: number, fenceChar: number, fenceLen: number): boolean {
  let p = start
  const maxIndent = start + 3 < end ? start + 3 : end
  while (p < maxIndent && text.charCodeAt(p) === 0x20) p++
  if (p >= end || text.charCodeAt(p) !== fenceChar) return false
  let q = p + 1
  while (q < end && text.charCodeAt(q) === fenceChar) q++
  if (q - p < fenceLen) return false
  while (q < end) {
    const c = text.charCodeAt(q)
    if (c !== 0x20 && c !== 0x09) return false
    q++
  }
  return true
}

/**
 * Splits a message still being written into blocks that are already final, followed by the block
 * being written. Concatenating the result restores the input, and every split lands where no
 * construct can reach across it, so rendering the parts is the same as rendering the whole. When
 * that cannot be guaranteed the message is returned whole: an extra parse costs less than wrong text.
 */
export function splitStreamingMarkdown(text: string): string[] {
  const segments: string[] = []
  const len = text.length
  let start = 0
  let blank = -1
  let offset = 0
  let fenceChar = 0
  let fenceLen = 0
  // The open fence began a top-level block, so its closing line ends a leaf block that no later
  // text can reach into: the blank line after it is a boundary whatever comes next, even a list.
  let fenceSeals = false
  let sealed = false
  let blockStart = true
  while (true) {
    const nl = text.indexOf('\n', offset)
    const lineEnd = nl < 0 ? len : nl
    const next = lineEnd + 1
    if (fenceChar !== 0) {
      if (isClosingFenceLine(text, offset, lineEnd, fenceChar, fenceLen)) {
        fenceChar = 0
        fenceLen = 0
        sealed = fenceSeals
      }
    } else if (isBlankSlice(text, offset, lineEnd)) {
      // The trailing element of the split is past the end of the text, so it never becomes a block.
      if (sealed && next <= len) {
        segments.push(text.slice(start, next))
        start = next
        sealed = false
        blank = -1
      } else blank = next
      blockStart = true
    } else {
      if (isWholeMessageOnlyLine(text, offset, lineEnd)) return [text]
      if (blank > start && !isClaimableBlockStart(text, offset, lineEnd)) {
        segments.push(text.slice(start, blank))
        start = blank
      }
      blank = -1
      sealed = false
      let p = offset
      const maxIndent = offset + 3 < lineEnd ? offset + 3 : lineEnd
      while (p < maxIndent && text.charCodeAt(p) === 0x20) p++
      const ch = p < lineEnd ? text.charCodeAt(p) : 0
      if (ch === 0x60 || ch === 0x7e) {
        let q = p + 1
        while (q < lineEnd && text.charCodeAt(q) === ch) q++
        if (q - p >= 3) {
          fenceChar = ch
          fenceLen = q - p
          // Indented fences belong to a list item or a quote, which the text after them can still extend.
          fenceSeals = blockStart && p === offset
        } else {
          fenceSeals = false
        }
      } else {
        fenceSeals = false
      }
      blockStart = false
    }
    offset = next
    if (nl < 0) break
  }
  segments.push(text.slice(start))
  return segments
}

/** One parse unit. Memoized so an appended chunk only re-parses the block it lands in. */
const MarkdownSegment = memo(function MarkdownSegment({ source, streaming, skills }: { source: string; streaming: boolean; skills: boolean }): ReactNode {
  // Its tables and task boxes are named in the interface language, so it draws again when that changes.
  useInterfaceLanguageState()
  // Node offsets are relative to this segment, so a fenced diagram is told its own source.
  const markdownSource = useMemo(() => ({ text: source, streaming }), [source, streaming])
  return <MarkdownSourceContext.Provider value={markdownSource}>
    <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={skills ? skillPlugins : undefined} components={components} urlTransform={urlTransform}>{source}</ReactMarkdown>
  </MarkdownSourceContext.Provider>
})

/** Renders one message's text as safe Markdown. Raw HTML stays literal text; only vetted web links are links. */
export const MessageContent = memo(function MessageContent({ text, streaming = false, onOpenLink, commands = false, skills = false }: MessageContentProps): ReactNode {
  const { t } = useLingui()
  const runCommand = useRunCommand()
  const [failedLink, setFailedLink] = useState<string | null>(null)
  // Sotto's words kept as messages and read when shown; main's as written.
  const [linkNotice, setLinkNotice] = useState<LaterWords | null>(null)
  const [linkMenu, setLinkMenu] = useState<{ url: string; anchor: HTMLElement; at: { x: number; y: number } } | null>(null)
  const [copyOutcome, showCopyOutcome] = useTransientFlag<'copied' | 'failed'>()
  const copyFeedback = copyOutcome === 'copied' ? t`Link copied` : copyOutcome === 'failed' ? t`Could not copy the link` : null
  const router = useWebLinkRouter()
  const revealLinks = useOwlFeature('reveal-linked-files')
  const markdownPanel = useOwlFeature('markdown-side-panel')
  const [fileMenu, setFileMenu] = useState<{ path: string; anchor: HTMLElement; at: { x: number; y: number } } | null>(null)
  const opener = useRef<(url: string, destination?: WebLinkDestination) => Promise<WebLinkResult> | WebLinkResult>(openWithBridge)
  opener.current = onOpenLink ?? ((url, destination) => router.open(url, destination))
  const context = useMemo<LinkActions>(() => ({
    open: (url, destination) => {
      setFailedLink(null)
      setLinkNotice(null)
      void Promise.resolve().then(() => destination === undefined ? opener.current(url) : opener.current(url, destination)).then(
        result => { if (!result.ok) { setFailedLink(url); setLinkNotice(result.message ?? null) } else setLinkNotice(result.message ?? null) },
        () => setFailedLink(url),
      )
    },
    menu: (url, anchor, at) => setLinkMenu({ url, anchor, at }),
    // Showing linked files is an Owl feature (ADR-0120): while it is off a file link stays inert text, as before.
    reveal: revealLinks && router.revealFile ? path => {
      setFailedLink(null)
      setLinkNotice(null)
      void router.revealFile?.(path).then(result => setLinkNotice(result.message ?? null), () => setLinkNotice(msg`Sotto could not show this file. Nothing was opened.`))
    } : undefined,
    // Opening Markdown files in the side panel is an Owl feature (ADR-0120, November 3 amendment): while it is off they show in their folder.
    markdown: markdownPanel && router.openFile ? (path, opener) => {
      setFailedLink(null)
      setLinkNotice(null)
      rememberLinkOpener(opener)
      router.openFile?.(path)
    } : undefined,
    // Opening a linked file, and showing one on a paired host in Files, are the same Owl feature (ADR-0120, November 12 amendment).
    file: revealLinks && router.revealFile && (router.openInApp || router.showHostFile) ? (path, opener) => {
      setFailedLink(null)
      setLinkNotice(null)
      if (router.fileOnHost?.(path)) {
        rememberLinkOpener(opener)
        void (router.showHostFile?.(path) ?? Promise.resolve<WebLinkResult>({ ok: false })).then(result => setLinkNotice(result.message ?? null), () => setLinkNotice(msg`Sotto could not show this file. Nothing was opened.`))
        return
      }
      const name = leftToRight(fileNameOf(path))
      void (router.openInApp?.(path) ?? Promise.resolve<WebLinkResult & { shown?: boolean }>({ ok: false })).then(
        result => setLinkNotice(result.shown ? msg({ message: `${name} is a program or script, so it was shown in its folder. Nothing was run.`, comment: '{name} is a file name.' }) : result.message ?? null),
        () => setLinkNotice(msg`Sotto could not open this file. Nothing was opened.`))
    } : undefined,
    onHost: path => router.fileOnHost?.(path) === true,
    download: revealLinks && router.showHostFile ? (path, opener) => {
      setFailedLink(null)
      setLinkNotice(null)
      rememberLinkOpener(opener)
      void router.showHostFile?.(path, true).then(result => setLinkNotice(result.message ?? null), () => setLinkNotice(msg`Sotto could not download this file. Nothing was saved. Try again.`))
    } : undefined,
    fileMenu: (path, anchor, at) => setFileMenu({ path, anchor, at }),
  }), [router, revealLinks, markdownPanel])
  const menuItems = (url: string): LinkMenuItem[] => {
    const web = !url.startsWith('mailto:')
    return [
      ...(web && router.canEmbed && !onOpenLink ? [{ id: 'embedded', label: t`Open in Sotto browser`, run: () => context.open(url, 'embedded') }] : []),
      { id: 'external', label: web ? t`Open in system browser` : t`Open in mail app`, run: () => context.open(url, 'external') },
      { id: 'copy', label: web ? t`Copy link` : t`Copy address`, run: () => { void writeClipboard(web ? url : linkLabel(url)).then(() => showCopyOutcome('copied'), () => showCopyOutcome('failed')) } },
    ]
  }
  const closeLinkMenu = useMemo(() => () => setLinkMenu(null), [])
  const closeFileMenu = useMemo(() => () => setFileMenu(null), [])
  const fileMenuItems = ({ path, anchor }: { path: string; anchor: HTMLElement }): LinkMenuItem[] => {
    const manager = fileManager()
    const sidePanel = context.markdown !== undefined && isMarkdownPath(path)
    // A file on a paired host is shown in Files and can be saved here; nothing on this computer can open or show it.
    const onHost = context.file !== undefined && context.onHost?.(path) === true
    return [
      ...(sidePanel ? [{ id: 'open', label: t`Open in side panel`, run: () => context.markdown?.(path, anchor) }] : []),
      ...(onHost ? [
        ...(sidePanel ? [] : [{ id: 'files', label: t({ message: 'Show in Files', comment: 'Shows a file on another computer in the Tools surface named Files.' }), run: () => context.file?.(path, anchor) }]),
        ...(context.download ? [{ id: 'download', label: t({ message: 'Download', comment: 'Saves a file on another computer to this computer\'s Downloads folder.' }), run: () => context.download?.(path, anchor) }] : []),
      ] : [
        // A program is never opened from a link, so Open is not offered for one.
        ...(context.file && !isProgramPath(path) ? [{ id: 'app', label: t({ message: 'Open', comment: 'Opens a file in its own app, or a folder in the file manager.' }), run: () => context.file?.(path, anchor) }] : []),
        ...(context.reveal ? [{ id: 'show', label: t({ message: `Show in ${manager}`, comment: '{manager} is File Explorer, Finder or the file manager.' }), run: () => context.reveal?.(path) }] : []),
      ]),
      { id: 'copy', label: t`Copy path`, run: () => { void writeClipboard(path).then(() => setLinkNotice(msg`Path copied.`), () => setLinkNotice(msg`Could not copy the path.`)) } },
    ]
  }
  const copyFailedLink = (): void => {
    if (!failedLink) return
    void writeClipboard(failedLink).then(() => { setFailedLink(null); showCopyOutcome('copied') }, () => showCopyOutcome('failed'))
  }
  // A deferred copy can be repeatedly interrupted by incoming snapshots, leaving
  // a running answer stale even after its latest text has reached the renderer.
  // A finished message is one document; a running one re-parses only its last block.
  const segments = useMemo(() => streaming ? splitStreamingMarkdown(text) : [text], [text, streaming])
  const failedHost = failedLink ? linkLabel(failedLink) : ''
  const menuHost = linkMenu ? linkLabel(linkMenu.url) : ''
  return <LinkContext.Provider value={context}><RunCommandContext.Provider value={commands ? runCommand : undefined}>
    <div className="rich-message" data-streaming={streaming || undefined} aria-busy={streaming || undefined}>
      {segments.map((source, index) => <MarkdownSegment key={index} source={source} streaming={streaming && index === segments.length - 1} skills={skills} />)}
      <div className="rich-message__feedback" role="status" aria-live="polite">
        {failedLink ? <><span>{shownWords(linkNotice) ?? t({ message: `Could not open ${failedHost}.`, comment: '{failedHost} is a web site\'s host name or an email address.' })}</span><button type="button" className="rich-message__feedback-action tt-focusable" onClick={copyFailedLink}>{t`Copy link`}</button></> : shownWords(linkNotice) ?? copyFeedback}
      </div>
    </div>
    {fileMenu ? <LinkMenu at={fileMenu.at} label={t({ message: `Link: ${ph({ file: leftToRight(fileMenu.path) })}`, comment: '{file} is a path to a file.' })} items={fileMenuItems(fileMenu)} returnFocus={fileMenu.anchor} onClose={closeFileMenu} /> : null}
    {linkMenu ? <LinkMenu at={linkMenu.at} label={t`Link: ${menuHost}`} items={menuItems(linkMenu.url)} returnFocus={linkMenu.anchor} onClose={closeLinkMenu} /> : null}
  </RunCommandContext.Provider></LinkContext.Provider>
})

/** The name a tile shows: bidirectional controls dropped, so "gpj.exe" cannot read as "exe.jpg". */
const attachmentName = (attachment: MessageAttachment): string => attachment.name.replace(BIDI_CONTROLS, '') || i18n._(msg({ message: 'Attachment', comment: 'An attachment with no name.' }))
export const attachmentDetails = (attachment: MessageAttachment, anyFile = false): string =>
  [anyFile ? fileTypeLabel(attachment.mimeType, attachmentName(attachment)) : attachmentTypeLabel(attachment.mimeType), formatAttachmentSize(attachment.sizeBytes)].filter(Boolean).join(' · ')

/**
 * One attachment. An image that can be shown is a button: a press opens it large, and right-click, Shift+F10 or the
 * ContextMenu key offers Open image and Copy image.
 */
function AttachmentTile({ attachment, origin, onOpen, onShown, anyFile }: {
  attachment: MessageAttachment; origin?: AttachmentOrigin | undefined; onOpen: (from: HTMLElement) => void
  /** Whether the tile is showing its image, which is what puts it in the viewer. */
  onShown: (id: string, shown: boolean) => void
  /** Once any file can be attached (ADR-0131), a file's tile names its type and claims no preview it could never have. */
  anyFile: boolean
}): ReactNode {
  const { t } = useLingui()
  const { source, awaiting } = useAttachmentSource(attachment, origin)
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [source])
  const showing = Boolean(source) && !failed
  useEffect(() => onShown(attachment.id, showing), [onShown, attachment.id, showing])
  const [menuAt, setMenuAt] = useState<{ readonly x: number; readonly y: number } | null>(null)
  const [feedback, copyImage] = useCopyImage()
  const frame = useRef<HTMLButtonElement>(null)
  const name = attachmentName(attachment)
  // Once any file can be attached, only the four raster types are images: an SVG, a BMP or a HEIC is a file (ADR-0131).
  const isImage = attachment.mimeType ? anyFile ? isImageAttachment(attachment.mimeType) : attachment.mimeType.startsWith('image/') : false
  const details = attachmentDetails(attachment, anyFile)
  if (source && !failed) {
    const openMenu = (point: { readonly x: number; readonly y: number } | null): void => {
      const rect = frame.current?.getBoundingClientRect()
      setMenuAt(point ?? { x: rect?.left ?? 0, y: (rect?.bottom ?? 0) + 4 })
    }
    const menuItems: LinkMenuItem[] = [
      { id: 'open', label: t`Open image`, run: () => { if (frame.current) onOpen(frame.current) } },
      { id: 'copy', label: t`Copy image`, run: () => copyImage(source) },
    ]
    return <figure className="rich-attachment rich-attachment--image" role="listitem">
      <button type="button" ref={frame} className="rich-attachment__frame tt-focusable" aria-label={t({ message: `Open ${name}`, comment: '{name} is an attached image\'s file name.' })} title={t`Open image · Right-click to copy`}
        aria-haspopup="menu" aria-expanded={menuAt ? true : undefined}
        onClick={event => onOpen(event.currentTarget)}
        onContextMenu={event => {
          event.preventDefault()
          // A keyboard-invoked context menu reports no pointer position, so it opens beside the image.
          openMenu(event.clientX === 0 && event.clientY === 0 ? null : { x: event.clientX, y: event.clientY })
        }}
        onKeyDown={event => {
          if (!(event.key === 'F10' && event.shiftKey) && event.key !== 'ContextMenu') return
          event.preventDefault()
          openMenu(null)
        }}>
        <img src={source} alt={name} decoding="async" draggable={false} onError={() => setFailed(true)} />
      </button>
      <figcaption><span className="rich-attachment__name" title={name}>{name}</span>
        {(feedback ?? details) && <span className="rich-attachment__meta" role="status" aria-live="polite" data-feedback={feedback ? '' : undefined}>{feedback ?? details}</span>}</figcaption>
      {menuAt ? <LinkMenu at={menuAt} label={t`Image: ${name}`} items={menuItems} returnFocus={frame.current} onClose={() => setMenuAt(null)} /> : null}
    </figure>
  }
  const reason = !attachment.mimeType || awaiting ? null : !isImage ? (anyFile ? null : t`No preview for this file type`) : failed ? t`Preview could not be shown` : t`Preview unavailable`
  return <div className="rich-attachment rich-attachment--file" role="listitem">
    {anyFile && attachment.mimeType && !isImage ? <AttachmentKindIcon kind={attachmentKind(name, attachment.mimeType)} size={16} />
      : isImage || !attachment.mimeType ? <ImageIcon size={16} aria-hidden="true" /> : <FileText size={16} aria-hidden="true" />}
    <span className="rich-attachment__text">
      <span className="rich-attachment__name" title={name}>{name}</span>
      {(details || reason) && <span className="rich-attachment__meta">{[details, reason].filter(Boolean).join(' · ')}</span>}
    </span>
  </div>
}

/** Submitted images with their name, type and size; metadata alone when no trusted preview exists. */
export function AttachmentPreviews({ attachments: given, notice, origin }: AttachmentPreviewsProps): ReactNode {
  useInterfaceLanguageState()
  const anyFile = useOwlFeature('attach-any-file')
  // Images come first, then every other file (ADR-0131).
  const attachments = useMemo(() => anyFile ? [...given.filter(item => attachmentKind(item.name, item.mimeType) === 'image' || !item.mimeType),
    ...given.filter(item => item.mimeType && attachmentKind(item.name, item.mimeType) !== 'image')] : given, [anyFile, given])
  const [open, setOpen] = useState<{ readonly id: string; readonly from: HTMLElement } | null>(null)
  const [shown, setShown] = useState<ReadonlySet<string>>(() => new Set())
  const onShown = useCallback((id: string, showing: boolean) => setShown(current => {
    if (current.has(id) === showing) return current
    const next = new Set(current)
    if (showing) next.add(id); else next.delete(id)
    return next
  }), [])
  if (!attachments.length && !notice) return null
  // The viewer steps through the message's images that its tiles are showing; one whose bytes are gone stays out.
  const count = attachments.length
  const images = attachments.filter(attachment => shown.has(attachment.id))
    .map(attachment => ({ id: attachment.id, preview: attachment.preview, name: attachmentName(attachment), details: attachmentDetails(attachment, anyFile) }))
  return <div className="rich-attachments">
    {!!attachments.length && <div className="rich-attachments__list" role="list" aria-label={plural(count, { one: 'Attachment', other: '# attachments' })}>
      {attachments.map(attachment => <AttachmentTile key={attachment.id} attachment={attachment} origin={origin} onShown={onShown} anyFile={anyFile} onOpen={from => setOpen({ id: attachment.id, from })} />)}
    </div>}
    {notice && <p className="rich-attachments__notice" role="note">{notice}</p>}
    {open && images.some(image => image.id === open.id)
      ? <AttachmentViewer images={images} origin={origin} startId={open.id} anchor={open.from} onClose={() => setOpen(null)} />
      : null}
  </div>
}
