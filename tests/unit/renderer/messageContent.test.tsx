// @vitest-environment jsdom
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentAttachmentPreviewDataSchema } from '../../../src/shared/agents'
import { AttachmentPreviews, MAX_HIGHLIGHTED_CODE_LENGTH, MessageContent, localFilePath, safeLinkUrl, sidewaysMore } from '../../../src/renderer/src/agents/MessageContent'
import { ThreadWebLinks } from '../../../src/renderer/src/tools/webLinks'
import { SentSkillsContext } from '../../../src/renderer/src/agents/sentSkills'
import { renderedPlainText } from '../../../src/renderer/src/agents/richActions'
import { LinkedFileRouteContext } from '../../../src/renderer/src/tools/webLinks'

const owl = vi.hoisted(() => ({ on: true, panel: false }))
vi.mock('../../../src/renderer/src/state/owlFeature', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/renderer/src/state/owlFeature')>(),
  useOwlFeature: (id: string) => id === 'reveal-linked-files' && owl.on || id === 'markdown-side-panel' && owl.panel,
}))

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAMAASsJTYQAAAAASUVORK5CYII='

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  delete (window as { sotto?: unknown }).sotto
})

function stubClipboard(write: (text: string) => Promise<void> = async () => undefined) {
  const writeText = vi.fn(write)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  return writeText
}

function assertInert(container: HTMLElement) {
  expect(container.querySelector('script, iframe, object, embed, style, form, svg foreignObject, img, video, audio, link, meta, base')).toBeNull()
  for (const element of container.querySelectorAll('*')) {
    for (const attribute of element.attributes) {
      expect(attribute.name.startsWith('on'), `${element.tagName} ${attribute.name}`).toBe(false)
      if (attribute.name === 'href' || attribute.name === 'src') expect(attribute.value).toMatch(/^(https?:\/\/|mailto:)/u)
    }
  }
  // Only title text may quote a rejected destination; no live attribute carries it.
  for (const element of container.querySelectorAll('*')) {
    for (const attribute of element.attributes) {
      if (attribute.name !== 'title') expect(attribute.value).not.toMatch(/javascript:|vbscript:|data:text/iu)
    }
  }
}

describe('rich message Markdown', () => {
  it('renders paragraphs, lists, tables, quotes, headings and inline code as readable blocks', () => {
    const { container } = render(<MessageContent text={[
      '# Result', '', 'The **fix** is in `site/help.html` and ~~old~~ paths are gone.', '',
      '- first', '- second', '  1. nested', '', '- [x] tests pass', '- [ ] deploy', '',
      '> Quoted note', '', '| File | Change |', '| --- | --- |', '| help.html | footer links |',
    ].join('\n')} />)
    expect(screen.getByRole('heading', { name: 'Result', level: 3 })).toBeInTheDocument()
    expect(screen.getByText('fix').tagName).toBe('STRONG')
    expect(screen.getByText('site/help.html').tagName).toBe('CODE')
    expect(screen.getByText('old').tagName).toBe('DEL')
    expect(container.querySelectorAll('ul > li').length).toBeGreaterThanOrEqual(4)
    expect(container.querySelector('ol > li')).toHaveTextContent('nested')
    const tasks = screen.getAllByRole('checkbox')
    expect(tasks).toHaveLength(2)
    expect(tasks[0]).toBeChecked()
    for (const task of tasks) expect(task).toBeDisabled()
    expect(container.querySelector('blockquote')).toHaveTextContent('Quoted note')
    const table = screen.getByRole('region', { name: 'Table' })
    expect(table).toHaveAttribute('tabindex', '0')
    expect(within(table).getByRole('columnheader', { name: 'Change' })).toBeInTheDocument()
    expect(within(table).getByRole('cell', { name: 'footer links' })).toBeInTheDocument()
  })

  it('shows raw HTML as literal text and never creates executable elements or handlers', () => {
    const attack = [
      '<script>alert(1)</script>', '', '<img src=x onerror="alert(2)">', '',
      '<iframe src="https://evil.example"></iframe>', '', '<a href="javascript:alert(3)">html link</a>', '',
      'Inline <b onclick="alert(4)">bold</b> and <style>body{display:none}</style>', '',
      '<svg><foreignObject><div>x</div></foreignObject></svg>',
    ].join('\n')
    const { container } = render(<MessageContent text={attack} />)
    assertInert(container)
    expect(container).toHaveTextContent('<script>alert(1)</script>')
    expect(container).toHaveTextContent('<img src=x onerror="alert(2)">')
    expect(container.querySelector('b')).toBeNull()
  })

  it('links only absolute web and mail URLs and leaves every other destination as plain text', () => {
    const onOpenLink = vi.fn(() => ({ ok: true }))
    const unsafe = ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'java%0ascript:alert(1)', 'vbscript:msgbox', 'data:text/html;base64,PHNjcmlwdD4=',
      'file:///C:/Windows/System32/cmd.exe', 'ms-settings:privacy', '//evil.example', '../relative/path', 'C:\\Users\\me\\secret.txt',
      'https://user:secret@example.com', '#user-content-fn-1']
    const { container } = render(<MessageContent onOpenLink={onOpenLink} text={[
      '[docs](https://example.com/docs?q=1)', '<https://auto.example/path>', '[mail](mailto:team@example.com)',
      ...unsafe.map((url, index) => `[bad ${index}](${url})`),
    ].join('\n\n')} />)
    const anchors = container.querySelectorAll('a')
    expect([...anchors].map(anchor => anchor.getAttribute('href'))).toEqual(['https://example.com/docs?q=1', 'https://auto.example/path', 'mailto:team@example.com'])
    for (const anchor of anchors) expect(anchor).toHaveAttribute('rel', 'noopener noreferrer')
    unsafe.forEach((_url, index) => expect(screen.getByText(`bad ${index}`).closest('a')).toBeNull())
    // The reason is part of the text for keyboard and screen reader users, not only a hover title.
    expect(screen.getByText('bad 0')).toHaveTextContent('bad 0 (link not opened: not a web address)')
    assertInert(container)
    expect(safeLinkUrl(' https://example.com ')).toBe('https://example.com/')
    expect(safeLinkUrl('https:\\\\example.com')).toBeNull()
  })

  it('opens a link through the callback on click or Enter and never navigates the window', async () => {
    const user = userEvent.setup()
    const onOpenLink = vi.fn(async () => ({ ok: true }))
    render(<MessageContent text="See [the docs](https://example.com/docs)." onOpenLink={onOpenLink} />)
    const link = screen.getByRole('link', { name: 'the docs' })
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    act(() => { link.dispatchEvent(click) })
    expect(click.defaultPrevented).toBe(true)
    await waitFor(() => expect(onOpenLink).toHaveBeenCalledWith('https://example.com/docs'))
    await user.tab()
    expect(link).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(onOpenLink).toHaveBeenCalledTimes(2))
    const middle = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 })
    act(() => { link.dispatchEvent(middle) })
    expect(middle.defaultPrevented).toBe(true)
  })

  it('uses the main-process link bridge by default and offers Copy link when opening fails', async () => {
    const openExternalLink = vi.fn(async () => ({ ok: false as const, reason: 'unavailable' as const }))
    ;(window as { sotto?: unknown }).sotto = { openExternalLink }
    const user = userEvent.setup()
    const writeText = stubClipboard()
    render(<MessageContent text="[status page](https://status.example.com/today)" />)
    await user.click(screen.getByRole('link', { name: 'status page' }))
    expect(openExternalLink).toHaveBeenCalledWith('https://status.example.com/today')
    expect(await screen.findByText('Could not open status.example.com.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Copy link' }))
    expect(writeText).toHaveBeenCalledWith('https://status.example.com/today')
    expect(await screen.findByText('Link copied')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull()
  })

  it('reports a failure when no link bridge exists', async () => {
    const user = userEvent.setup()
    render(<MessageContent text="[site](https://example.com)" />)
    await user.click(screen.getByRole('link', { name: 'site' }))
    expect(await screen.findByText('Could not open example.com.')).toBeInTheDocument()
  })

  it('never loads Markdown images, remote or inline, and labels them instead', () => {
    const { container } = render(<MessageContent text={`![tracking pixel](https://tracker.example/p.gif?u=1)\n\n![inline](${PNG})\n\n![](javascript:alert(1))`} />)
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByRole('img', { name: 'Image not loaded: tracking pixel' })).toHaveTextContent('not loaded from tracker.example')
    expect(screen.getByRole('img', { name: 'Image not loaded: inline' })).toHaveTextContent('not loaded')
    expect(container.innerHTML).not.toContain('tracker.example/p.gif')
    assertInert(container)
  })
})

describe('code blocks', () => {
  it('says which edge of a block holds the rest of a line that runs past it', () => {
    expect(sidewaysMore(0, 600, 600)).toBeUndefined()
    expect(sidewaysMore(0, 601, 600)).toBeUndefined()
    expect(sidewaysMore(0, 900, 600)).toBe('end')
    expect(sidewaysMore(150, 900, 600)).toBe('start end')
    expect(sidewaysMore(300, 900, 600)).toBe('start')
    // A block whose lines all fit carries no mark, and its code stays one keyboard stop that names it.
    render(<MessageContent text={'```ts\nconst a = 1\n```'} />)
    const block = screen.getByLabelText('ts code block').closest('.rich-code__body')
    expect(block).not.toHaveAttribute('data-more')
  })

  it('uses the main-owned copy-only path when browser clipboard permission is denied', async () => {
    const user = userEvent.setup()
    const browserCopy = stubClipboard(async () => { throw new Error('Browser clipboard denied') })
    const deliverOutput = vi.fn<NonNullable<Window['sotto']>['deliverOutput']>().mockResolvedValue('copied')
    Object.defineProperty(window, 'sotto', { configurable: true, value: { deliverOutput } })
    render(<MessageContent text={'```ts\n  const answer = 42;\n```'} />)
    await user.click(screen.getByRole('button', { name: 'Copy ts code' }))
    expect(await screen.findByText('Copied')).toBeInTheDocument()
    expect(deliverOutput).toHaveBeenCalledWith({ text: '  const answer = 42;', autoPaste: false, pasteDelayMs: 50 })
    expect(browserCopy).not.toHaveBeenCalled()
    deliverOutput.mockResolvedValueOnce({ ok: false, reason: 'unavailable' })
    await user.click(screen.getByRole('button', { name: 'Copy ts code' }))
    expect(await screen.findByText('Copy failed')).toBeInTheDocument()
    expect(browserCopy).not.toHaveBeenCalled()
  })

  it('highlights declared languages without HTML injection and copies the exact code with feedback', async () => {
    const user = userEvent.setup()
    const writeText = stubClipboard()
    const code = 'const greeting = "<img src=x onerror=alert(1)>"\nfunction run() { return 42 }'
    const { container } = render(<MessageContent text={`\`\`\`ts\n${code}\n\`\`\``} />)
    const block = screen.getByLabelText('ts code block')
    expect(block.tagName).toBe('PRE')
    await waitFor(() => expect(block.querySelector('.hljs-keyword')).toHaveTextContent('const'))
    expect(block.querySelector('.hljs-string')).toHaveTextContent('"<img src=x onerror=alert(1)>"')
    expect(block).toHaveTextContent('function run() { return 42 }')
    assertInert(container)
    await user.click(screen.getByRole('button', { name: 'Copy ts code' }))
    expect(writeText).toHaveBeenCalledWith(code)
    expect(screen.getByText('Copied')).toBeInTheDocument()
  })

  it('renders a code block readable before its highlighter arrives, then highlights it', async () => {
    render(<MessageContent text={'```ts\nconst answer = 42\n```'} />)
    const block = screen.getByLabelText('ts code block')
    expect(block).toHaveTextContent('const answer = 42')
    await waitFor(() => expect(block.querySelector('.hljs-keyword')).toHaveTextContent('const'))
    expect(block).toHaveTextContent('const answer = 42')
  })

  it('leaves the block plain when the highlighter cannot load, and a later block tries again', async () => {
    // Fresh modules so the cached highlighter from earlier tests does not mask the rejection.
    vi.resetModules()
    let imports = 0
    vi.doMock('lowlight', async () => {
      imports += 1
      if (imports === 1) throw new Error('missing chunk')
      return vi.importActual('lowlight')
    })
    const { MessageContent: Fresh } = await import('../../../src/renderer/src/agents/MessageContent')
    render(<Fresh text={'```ts\nconst a = 1\n```'} />)
    const block = screen.getByLabelText('ts code block')
    expect(block).toHaveTextContent('const a = 1')
    await waitFor(() => expect(imports).toBe(1))
    await act(async () => undefined)
    expect(block.querySelector('.hljs-keyword')).toBeNull()
    render(<Fresh text={'```ts\nconst b = 2\n```'} />)
    await waitFor(() => expect(imports).toBe(2))
    vi.doUnmock('lowlight')
  })

  it('reaches the copy control and the scrollable code by keyboard and reports copy failures', async () => {
    const user = userEvent.setup()
    stubClipboard(async () => { throw new Error('denied') })
    render(<MessageContent text={'```\nplain text line that is very long '.padEnd(400, 'x') + '\n```'} />)
    expect(screen.getByText('Code')).toBeInTheDocument()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Copy code' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(await screen.findByText('Copy failed')).toBeInTheDocument()
    await user.tab()
    expect(screen.getByLabelText('Code code block')).toHaveFocus()
  })

  it('shows unknown and oversized code as plain text', () => {
    const huge = 'let x = 1;\n'.repeat(Math.ceil(MAX_HIGHLIGHTED_CODE_LENGTH / 11) + 10)
    const { container } = render(<MessageContent text={`\`\`\`not-a-language\nlet y = 2\n\`\`\`\n\n\`\`\`js\n${huge}\`\`\``} />)
    expect(screen.getByText('not-a-language')).toBeInTheDocument()
    expect(container.querySelector('.hljs-keyword')).toBeNull()
    expect(container.querySelectorAll('pre')[1]!.textContent!.length).toBeGreaterThan(MAX_HIGHLIGHTED_CODE_LENGTH)
  })
})

describe('streaming', () => {
  const answer = [
    'Here is the **plan**:', '', '1. Read `src/app.ts`', '2. Fix [the link](https://example.com/a)', '',
    '| Step | State |', '| --- | --- |', '| build | ok |', '', '```ts', 'export const done = true', '```', '',
    '> <script>alert(1)</script> stays text', '', '![pixel](https://tracker.example/x.gif)',
  ].join('\n')

  it('renders every partial prefix of an answer safely and keeps earlier content stable', () => {
    const view = render(<MessageContent text="" streaming />)
    for (let end = 1; end <= answer.length; end += 5) {
      view.rerender(<MessageContent text={answer.slice(0, end)} streaming />)
      assertInert(view.container)
    }
    view.rerender(<MessageContent text={answer} streaming={false} />)
    assertInert(view.container)
    expect(screen.getByRole('link', { name: 'the link' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Table' })).toBeInTheDocument()
    expect(screen.getByLabelText('ts code block')).toHaveTextContent('export const done = true')
  })

  it('shows an unfinished fence as code and an unfinished link as text while streaming', () => {
    const view = render(<MessageContent text={'Working on it\n\n```py\nprint("hi")\n[unfinished](https://exa'} streaming />)
    expect(view.container.querySelector('.rich-message')).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByLabelText('py code block')).toHaveTextContent('print("hi")')
    view.rerender(<MessageContent text={'Working on it [unfinished](https://exa'} streaming />)
    expect(screen.queryByRole('link', { name: 'unfinished' })).toBeNull()
    expect(view.container).toHaveTextContent('[unfinished](https://exa')
    view.rerender(<MessageContent text={'Working on it [unfinished](https://example.com)'} />)
    expect(view.container.querySelector('.rich-message')).not.toHaveAttribute('aria-busy')
    expect(screen.getByRole('link', { name: 'unfinished' })).toBeInTheDocument()
  })

  it('keeps a code block copy state while more text streams in after it', async () => {
    const user = userEvent.setup()
    stubClipboard()
    const first = '```sh\nnpm test\n```\n\nRunning'
    const view = render(<MessageContent text={first} streaming />)
    await user.click(screen.getByRole('button', { name: 'Copy sh code' }))
    view.rerender(<MessageContent text={`${first} the suite now.`} streaming />)
    expect(screen.getByText('Copied')).toBeInTheDocument()
  })
})

describe('attachment previews', () => {
  const largePreview = (index: number, characters = 2 * 1024 * 1024): string =>
    `data:image/png;base64,${PNG.split(',')[1]!.slice(0, 32)}${'A'.repeat(characters)}${btoa(String.fromCharCode(index, 0, 0))}`

  it('evicts validated data URLs by retained bytes before reaching the entry limit', () => {
    const validate = vi.spyOn(agentAttachmentPreviewDataSchema, 'safeParse')
    const sources = [1, 2, 3].map(index => largePreview(index, 3 * 1024 * 1024))
    const show = (dataUrl: string) => render(<AttachmentPreviews attachments={[{ id: 'large-inline', name: 'large.png', preview: { dataUrl } }]} />)
    for (const source of sources) { show(source); expect(screen.getByRole('img')).toHaveAttribute('src', source); cleanup() }
    show(sources[0]!)
    expect(validate.mock.calls.filter(([value]) => (value as { dataUrl: string }).dataUrl === sources[0])).toHaveLength(2)
  })

  it('evicts fetched preview bytes when requests resolve and refetches an evicted image', async () => {
    const attachmentPreview = vi.fn(async ({ attachmentId }: { attachmentId: string }) => ({ dataUrl: largePreview(Number(attachmentId), 3 * 1024 * 1024) }))
    ;(window as { sotto?: unknown }).sotto = { agents: { attachmentPreview } }
    const origin = { threadId: 'byte-bound', messageId: 'message' }
    const show = (id: string) => render(<AttachmentPreviews origin={origin} attachments={[{ id, name: 'large.png', preview: { available: true } }]} />)
    for (const id of ['1', '2', '3']) { show(id); await screen.findByRole('img'); cleanup() }
    show('1')
    await screen.findByRole('img')
    expect(attachmentPreview).toHaveBeenCalledTimes(4)
  })

  it('draws an individually oversized preview without retaining it in either cache', async () => {
    const dataUrl = largePreview(4, 9 * 1024 * 1024)
    const validate = vi.spyOn(agentAttachmentPreviewDataSchema, 'safeParse')
    const attachmentPreview = vi.fn(async () => ({ dataUrl }))
    ;(window as { sotto?: unknown }).sotto = { agents: { attachmentPreview } }
    const show = () => render(<AttachmentPreviews origin={{ threadId: 'oversized', messageId: 'message' }} attachments={[{ id: '4', name: 'large.png', preview: { available: true } }]} />)
    show(); await screen.findByRole('img'); cleanup()
    show(); await screen.findByRole('img')
    expect(attachmentPreview).toHaveBeenCalledTimes(2)
    expect(validate.mock.calls.filter(([value]) => (value as { dataUrl: string }).dataUrl === dataUrl).length).toBeGreaterThanOrEqual(2)
  })

  it('retains an ordinary large ASCII preview across an oversized request', async () => {
    const normal = largePreview(5, 5 * 1024 * 1024)
    const oversized = largePreview(6, 9 * 1024 * 1024)
    const validate = vi.spyOn(agentAttachmentPreviewDataSchema, 'safeParse')
    const attachmentPreview = vi.fn(async ({ attachmentId }: { attachmentId: string }) => ({ dataUrl: attachmentId === 'normal' ? normal : oversized }))
    ;(window as { sotto?: unknown }).sotto = { agents: { attachmentPreview } }
    const show = (id: string) => render(<AttachmentPreviews origin={{ threadId: 'oversized-admission', messageId: 'message' }} attachments={[{ id, name: `${id}.png`, preview: { available: true } }]} />)
    for (const id of ['normal', 'oversized', 'normal']) { show(id); await screen.findByRole('img'); cleanup() }
    expect(attachmentPreview.mock.calls.filter(([request]) => request.attachmentId === 'normal')).toHaveLength(1)
    // Inline reuse reaches validation even when the fetch cache supplied the previous render.
    render(<AttachmentPreviews attachments={[{ id: 'inline-normal', name: 'normal.png', preview: { dataUrl: normal } }]} />)
    expect(screen.getByRole('img')).toHaveAttribute('src', normal)
    expect(validate.mock.calls.filter(([value]) => (value as { dataUrl: string }).dataUrl === normal)).toHaveLength(1)
  })

  it('keeps all 64 fetched previews when an oversized request completes', async () => {
    const attachmentPreview = vi.fn(async ({ attachmentId }: { attachmentId: string }) => ({
      dataUrl: largePreview(Number(attachmentId), attachmentId === '65' ? 9 * 1024 * 1024 : 1024),
    }))
    ;(window as { sotto?: unknown }).sotto = { agents: { attachmentPreview } }
    const show = (id: string) => render(<AttachmentPreviews origin={{ threadId: 'full-cache-oversized', messageId: 'message' }} attachments={[{ id, name: `${id}.png`, preview: { available: true } }]} />)
    for (let id = 1; id <= 65; id++) { show(String(id)); await screen.findByRole('img'); cleanup() }
    for (let id = 1; id <= 64; id++) { show(String(id)); await screen.findByRole('img'); cleanup() }
    expect(attachmentPreview).toHaveBeenCalledTimes(65)
  })

  it('shows a validated submitted image with readable name, type and size', () => {
    render(<AttachmentPreviews attachments={[{ id: 'a', name: 'footer.png', mimeType: 'image/png', sizeBytes: 1_468_006, preview: { dataUrl: PNG } }]} />)
    const image = screen.getByRole('img', { name: 'footer.png' })
    expect(image).toHaveAttribute('src', PNG)
    expect(screen.getByRole('list', { name: 'Attachment' })).toHaveTextContent('footer.pngPNG · 1.4 MB')
  })

  it('falls back to metadata for unsafe, mismatched, missing or broken previews', () => {
    const svg = `data:image/svg+xml;base64,${btoa('<svg onload="alert(1)"/>')}`
    const html = `data:text/html;base64,${btoa('<script>alert(1)</script>')}`
    const mismatched = `data:image/jpeg;base64,${PNG.split(',')[1]}`
    const { container } = render(<AttachmentPreviews attachments={[
      { id: '1', name: 'vector.svg', mimeType: 'image/svg+xml', sizeBytes: 30, preview: { dataUrl: svg } },
      { id: '2', name: 'page.png', mimeType: 'image/png', sizeBytes: 30, preview: { dataUrl: html } },
      { id: '3', name: 'remote.png', mimeType: 'image/png', sizeBytes: 30, preview: { dataUrl: 'https://tracker.example/x.png' } },
      { id: '4', name: 'wrong.jpg', mimeType: 'image/jpeg', sizeBytes: 30, preview: { dataUrl: mismatched } },
      { id: '5', name: 'evicted.png', mimeType: 'image/png', sizeBytes: 2048 },
      { id: '6', name: 'notes.pdf', mimeType: 'application/pdf', sizeBytes: 12_000 },
      { id: '7', name: 'pending.png' },
    ]} />)
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getAllByRole('listitem')).toHaveLength(7)
    expect(screen.getByText('evicted.png').parentElement).toHaveTextContent('PNG · 2 KB · Preview unavailable')
    expect(screen.getByText('notes.pdf').parentElement).toHaveTextContent('PDF · 12 KB · No preview for this file type')
    expect(screen.getByText('pending.png').parentElement).toHaveTextContent(/^pending\.png$/u)
    expect(container.innerHTML).not.toMatch(/tracker\.example|svg\+xml;base64|text\/html/u)
  })

  it('fetches a submitted image through the bridge once and caches it for later renders', async () => {
    const attachmentPreview = vi.fn(async () => ({ dataUrl: PNG }))
    ;(window as { sotto?: unknown }).sotto = { agents: { attachmentPreview } }
    const attachments = [{ id: 'fetched', name: 'shot.png', mimeType: 'image/png', sizeBytes: 900, preview: { available: true as const } }]
    const origin = { threadId: 'workshop', messageId: 'message' }
    const view = render(<AttachmentPreviews attachments={attachments} origin={origin} />)
    // The published state carried no bytes, so the tile starts as the metadata placeholder.
    expect(view.container.querySelector('img')).toBeNull()
    expect(screen.getByText('shot.png').parentElement).toHaveTextContent('PNG · 900 B')
    expect(attachmentPreview).toHaveBeenCalledWith({ threadId: 'workshop', messageId: 'message', attachmentId: 'fetched' })
    await waitFor(() => expect(screen.getByRole('img', { name: 'shot.png' })).toHaveAttribute('src', PNG))
    cleanup()
    render(<AttachmentPreviews attachments={attachments} origin={origin} />)
    await waitFor(() => expect(screen.getByRole('img', { name: 'shot.png' })).toHaveAttribute('src', PNG))
    expect(attachmentPreview).toHaveBeenCalledTimes(1)
  })

  it('keeps the metadata tile when no preview comes back and never asks without a message to ask about', async () => {
    const attachmentPreview = vi.fn(async () => null)
    ;(window as { sotto?: unknown }).sotto = { agents: { attachmentPreview } }
    const attachment = { id: 'missing', name: 'gone.png', mimeType: 'image/png', sizeBytes: 2048, preview: { available: true as const } }
    const { container, rerender } = render(<AttachmentPreviews attachments={[attachment]} origin={{ threadId: 'workshop', messageId: 'message' }} />)
    await waitFor(() => expect(screen.getByText('gone.png').parentElement).toHaveTextContent('PNG · 2 KB · Preview unavailable'))
    expect(container.querySelector('img')).toBeNull()
    rerender(<AttachmentPreviews attachments={[{ ...attachment, id: 'unasked' }]} />)
    expect(attachmentPreview).toHaveBeenCalledTimes(1)
  })

  it('replaces a preview the browser cannot decode with metadata', () => {
    const { container } = render(<AttachmentPreviews attachments={[{ id: 'a', name: 'shot.png', mimeType: 'image/png', sizeBytes: 900, preview: { dataUrl: PNG } }]} />)
    fireEvent.error(screen.getByRole('img', { name: 'shot.png' }))
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByText('shot.png').parentElement).toHaveTextContent('PNG · 900 B · Preview could not be shown')
  })

  it('strips bidirectional controls from names and shows a provider limit note', () => {
    render(<AttachmentPreviews notice="This model does not support screenshots." attachments={[{ id: 'a', name: 'invoice\u202Egnp.exe', mimeType: 'application/octet-stream', sizeBytes: 10 }]} />)
    expect(screen.getByText('invoicegnp.exe')).toBeInTheDocument()
    expect(screen.getByRole('note')).toHaveTextContent('This model does not support screenshots.')
  })
})

describe('image viewer', () => {
  const images = [
    { id: 'one', name: 'first.png', mimeType: 'image/png', sizeBytes: 900, preview: { dataUrl: PNG } },
    { id: 'two', name: 'second.png', mimeType: 'image/png', sizeBytes: 2048, preview: { dataUrl: PNG } },
    { id: 'doc', name: 'notes.pdf', mimeType: 'application/pdf', sizeBytes: 12_000 },
  ]
  const inPane = () => render(<section className="thread-pane"><header><button type="button">Pane control</button></header><AttachmentPreviews attachments={images} /></section>)

  it('opens a sent image over its pane, steps through the message images and returns focus on Escape', async () => {
    const user = userEvent.setup()
    const { container } = inPane()
    const pane = container.querySelector<HTMLElement>('.thread-pane')!
    const header = pane.querySelector<HTMLElement>('header')!
    const thumbnail = screen.getByRole('button', { name: 'Open first.png' })
    await user.click(thumbnail)
    const viewer = screen.getByRole('dialog', { name: /first\.png/u })
    expect(viewer.parentElement).toBe(pane)
    expect(viewer).toHaveAttribute('data-scope', 'pane')
    expect(header.inert).toBe(true)
    expect(within(viewer).getByRole('img', { name: 'first.png' })).toHaveAttribute('src', PNG)
    expect(viewer).toHaveTextContent('PNG · 900 B · 1 of 2')
    const strip = within(viewer).getByRole('group', { name: 'Images in this message' })
    // The PDF has no picture, so the strip holds the two images.
    expect(within(strip).getAllByRole('button')).toHaveLength(2)
    expect(document.activeElement).toBe(within(viewer).getByRole('group', { name: 'Image view' }))

    // Zoomed in or not, Left and Right step through the images.
    await user.keyboard('+')
    expect(within(viewer).getByRole('button', { name: 'Fit to view' })).toHaveAttribute('aria-pressed', 'false')
    await user.keyboard('{ArrowRight}')
    expect(within(viewer).getByRole('img', { name: 'second.png' })).toBeInTheDocument()
    expect(within(strip).getByRole('button', { name: 'Show second.png, 2 of 2' })).toHaveAttribute('aria-current', 'true')
    await user.keyboard('{ArrowRight}')
    expect(within(viewer).getByRole('img', { name: 'first.png' })).toBeInTheDocument()
    await user.click(within(strip).getByRole('button', { name: 'Show second.png, 2 of 2' }))
    expect(viewer).toHaveTextContent('PNG · 2 KB · 2 of 2')

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(header.inert).toBe(false)
    expect(document.activeElement).toBe(thumbnail)
  })

  it('keeps Tab inside the viewer', async () => {
    const user = userEvent.setup()
    inPane()
    await user.click(screen.getByRole('button', { name: 'Open first.png' }))
    const viewer = screen.getByRole('dialog')
    within(viewer).getByRole('button', { name: 'Show second.png, 2 of 2' }).focus()
    await user.tab()
    expect(viewer.contains(document.activeElement)).toBe(true)
    within(viewer).getByRole('button', { name: 'Zoom out' }).focus()
    await user.tab({ shift: true })
    expect(viewer.contains(document.activeElement)).toBe(true)
  })

  it('copies the image through main, from the viewer and from the thumbnail menu', async () => {
    const user = userEvent.setup()
    const copyImage = vi.fn(async (): Promise<{ ok: true } | { ok: false; reason: 'unavailable' }> => ({ ok: true }))
    ;(window as { sotto?: unknown }).sotto = { copyImage }
    inPane()
    await user.click(screen.getByRole('button', { name: 'Open first.png' }))
    const viewer = screen.getByRole('dialog')
    await user.click(within(viewer).getByRole('button', { name: 'Copy image' }))
    await waitFor(() => expect(viewer.querySelector('.rich-code__status')).toHaveTextContent('Copied image'))
    expect(copyImage).toHaveBeenCalledWith({ dataUrl: PNG })
    await user.keyboard('{Control>}c{/Control}')
    await waitFor(() => expect(copyImage).toHaveBeenCalledTimes(2))
    await user.keyboard('{Escape}')

    const thumbnail = screen.getByRole('button', { name: 'Open first.png' })
    thumbnail.focus()
    await user.keyboard('{Shift>}{F10}{/Shift}')
    const menu = screen.getByRole('menu', { name: 'Image: first.png' })
    expect(within(menu).getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Open image', 'Copy image'])
    await user.click(within(menu).getByRole('menuitem', { name: 'Copy image' }))
    await waitFor(() => expect(copyImage).toHaveBeenCalledTimes(3))
    expect(await screen.findByText('Copied image')).toBeInTheDocument()

    copyImage.mockResolvedValueOnce({ ok: false, reason: 'unavailable' })
    thumbnail.focus()
    await user.keyboard('{Shift>}{F10}{/Shift}')
    await user.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Copy image' }))
    expect(await screen.findByText('Could not copy the image. Try again.')).toBeInTheDocument()

    thumbnail.focus()
    await user.keyboard('{Shift>}{F10}{/Shift}')
    await user.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Open image' }))
    expect(screen.getByRole('dialog', { name: /first\.png/u })).toBeInTheDocument()
  })

  it('shows the result of the latest copy, not an older one that fails later', async () => {
    const user = userEvent.setup()
    let failFirst: (() => void) | undefined
    const copyImage = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { failFirst = () => resolve({ ok: false, reason: 'unavailable' }) }))
      .mockResolvedValue({ ok: true })
    ;(window as { sotto?: unknown }).sotto = { copyImage }
    inPane()
    await user.click(screen.getByRole('button', { name: 'Open first.png' }))
    const viewer = screen.getByRole('dialog')
    const copy = within(viewer).getByRole('button', { name: 'Copy image' })
    await user.click(copy)
    await user.click(copy)
    const status = viewer.querySelector('.rich-code__status')!
    await waitFor(() => expect(status).toHaveTextContent('Copied image'))
    await act(async () => { failFirst!() })
    expect(status).toHaveTextContent('Copied image')
  })

  it('leaves an image it cannot show out of the viewer and its strip', async () => {
    const user = userEvent.setup()
    render(<section className="thread-pane"><AttachmentPreviews attachments={[
      images[0]!,
      { id: 'gone', name: 'gone.png', mimeType: 'image/png', sizeBytes: 2048, preview: { dataUrl: 'data:image/png;base64,bm90IGFuIGltYWdl' } },
    ]} /></section>)
    await user.click(screen.getByRole('button', { name: 'Open first.png' }))
    const viewer = screen.getByRole('dialog')
    expect(viewer).not.toHaveTextContent('1 of 2')
    expect(within(viewer).queryByRole('group', { name: 'Images in this message' })).toBeNull()
    await user.keyboard('{ArrowRight}')
    expect(within(viewer).getByRole('img', { name: 'first.png' })).toBeInTheDocument()
  })

  it('opens over the window when the message is not in a pane, and shows one image without a strip', async () => {
    const user = userEvent.setup()
    render(<AttachmentPreviews attachments={[images[0]!]} />)
    await user.click(screen.getByRole('button', { name: 'Open first.png' }))
    const viewer = screen.getByRole('dialog')
    expect(viewer.parentElement).toBe(document.body)
    expect(viewer).toHaveAttribute('data-scope', 'window')
    expect(viewer).not.toHaveTextContent('1 of 1')
    expect(within(viewer).queryByRole('group', { name: 'Images in this message' })).toBeNull()
  })
})

describe('a link to a Markdown file', () => {
  const opened = vi.fn()
  const route = { open: opened, readerOf: (threadId: string): string => threadId }
  const inThread = (text: string): ReturnType<typeof render> => render(<LinkedFileRouteContext.Provider value={route}><ThreadWebLinks threadId="thread" threadTitle="Thread"><MessageContent text={text} /></ThreadWebLinks></LinkedFileRouteContext.Provider>)
  beforeEach(() => { owl.panel = true; opened.mockClear(); (window as { sotto?: unknown }).sotto = { platform: 'win32', files: { revealLink: vi.fn(async () => ({ ok: true as const, value: {} })) } } })
  afterEach(() => { owl.panel = false; delete (window as { sotto?: unknown }).sotto })

  it('opens in the side panel on a press or Enter, and is never something the window could navigate to', async () => {
    const user = userEvent.setup()
    const { container } = inThread('Wrote [the plan](</home/me/docs/plan.md>).')
    const link = screen.getByRole('link', { name: 'Open /home/me/docs/plan.md in the side panel' })
    expect(link).not.toHaveAttribute('href')
    await user.click(link)
    expect(opened).toHaveBeenLastCalledWith('thread', '/home/me/docs/plan.md')
    link.focus(); await user.keyboard('{Enter}')
    expect(opened).toHaveBeenCalledTimes(2)
    assertInert(container)
  })

  it('makes a relative path in inline code a link, and leaves other code alone', async () => {
    inThread('See `docs/plan.md:12`, `README.md`, `npm test` and `a b.md`.')
    await userEvent.click(screen.getByRole('link', { name: 'Open docs/plan.md:12 in the side panel' }))
    expect(opened).toHaveBeenLastCalledWith('thread', 'docs/plan.md:12')
    expect(screen.getByRole('link', { name: 'Open README.md in the side panel' })).toBeInTheDocument()
    expect(screen.getAllByRole('link')).toHaveLength(2)
  })

  it('offers the side panel, the folder and the path on its menu, by pointer and by keyboard', async () => {
    const user = userEvent.setup()
    inThread('[plan](/home/me/plan.md)')
    const link = screen.getByRole('link', { name: 'Open /home/me/plan.md in the side panel' })
    fireEvent.contextMenu(link, { clientX: 20, clientY: 30 })
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Open in side panel', 'Open', 'Show in File Explorer', 'Copy path'])
    await user.click(screen.getByRole('menuitem', { name: 'Show in File Explorer' }))
    expect((window as unknown as { sotto: { files: { revealLink: unknown } } }).sotto.files.revealLink).toHaveBeenCalledWith({ threadId: 'thread', path: '/home/me/plan.md' })
    link.focus(); await user.keyboard('{Shift>}{F10}{/Shift}')
    await user.click(screen.getByRole('menuitem', { name: 'Open in side panel' }))
    expect(opened).toHaveBeenLastCalledWith('thread', '/home/me/plan.md')
  })

  // Every form agents were seen writing in real Claude Code and Codex replies on Windows and Linux (November 9, 2026).
  it.each([
    ['Codex on Windows: a slash before the drive, in angle brackets with a space', '[project instructions](</D:/Seduce Jensen/AGENTS.md>)', 'D:/Seduce Jensen/AGENTS.md'],
    ['the same with a dot folder', '[run checklist](</D:/Seduce Jensen/.zstack/refinement-five-rounds.md>)', 'D:/Seduce Jensen/.zstack/refinement-five-rounds.md'],
    ['a slash before the drive and a line', '[note](/C:/Users/zache/AppData/Roaming/sotto/docs/verification/note.md:12)', 'C:/Users/zache/AppData/Roaming/sotto/docs/verification/note.md:12'],
    ['the drive first with forward slashes', '[audit](D:/Security%20Audit/SECURITY_AUDIT.md)', 'D:/Security Audit/SECURITY_AUDIT.md'],
    ['the drive first in angle brackets with a line', '[brief](<D:/Talk to Text Application/AGENTS.md:80>)', 'D:/Talk to Text Application/AGENTS.md:80'],
    ['backslashes and a dot folder (#2218)', '[CLAUDE.md](C:\\Users\\zache\\.claude\\CLAUDE.md)', 'C:\\Users\\zache\\.claude\\CLAUDE.md'],
    ['backslashes and a dot folder in angle brackets', '[skill](<C:\\Users\\zache\\.agents\\skills\\review\\SKILL.md>)', 'C:\\Users\\zache\\.agents\\skills\\review\\SKILL.md'],
    ['spaces without angle brackets, which Markdown leaves as text', 'Read [the audit](D:/Watcher Audit/Watcher audit 2026-11-05.md) first.', 'D:/Watcher Audit/Watcher audit 2026-11-05.md'],
    ['backslashes and spaces without angle brackets', '[agents](D:\\Crash Sim\\.agents\\AGENTS.md)', 'D:\\Crash Sim\\.agents\\AGENTS.md'],
    ['a home path with backslashes and a dot folder', '[instructions](<~\\.claude\\CLAUDE.md>)', '~\\.claude\\CLAUDE.md'],
    ['a relative path with backslashes and a dot folder', '[instructions](<.\\.claude\\CLAUDE.md>)', '.\\.claude\\CLAUDE.md'],
    ['doubled backslashes, which Markdown reads as one', '[audit](D:\\\\Watcher Audit\\\\audit.md)', 'D:\\Watcher Audit\\audit.md'],
    ['a file URL', '[plan](file:///C:/Users/me/My%20Plans/plan.md)', 'C:/Users/me/My Plans/plan.md'],
    ['a Linux path in angle brackets with a space and a line', '[report](</home/zach/Projects/Anime Rivals/.zstack/film.md:14>)', '/home/zach/Projects/Anime Rivals/.zstack/film.md:14'],
    ['a Linux path with an encoded space', '[report](/home/zach/Projects/Anime%20Rivals/docs/full-film.md)', '/home/zach/Projects/Anime Rivals/docs/full-film.md'],
    ['a home path', '[notes](~/notes/plan.md)', '~/notes/plan.md'],
    ['a relative path', '[guide](docs/guide.md)', 'docs/guide.md'],
    ['a relative path up a folder', '[note](../verification/2026-10-10-watcher-owl-gate.md)', '../verification/2026-10-10-watcher-owl-gate.md'],
    ['a relative path into a dot folder', '[ADR](./.agents/adr/0002-ship-as-a-plugin.md)', './.agents/adr/0002-ship-as-a-plugin.md'],
    ['a line anchor', '[socket](docs/host-protocol.md#L628)', 'docs/host-protocol.md#L628'],
    ['a heading anchor', '[reading a failure](docs/ci.md#reading-a-failure)', 'docs/ci.md#reading-a-failure'],
  ])('opens %s in the side panel', async (_form, text, path) => {
    inThread(text)
    await userEvent.click(screen.getByRole('link', { name: /in the side panel$/u }))
    expect(opened).toHaveBeenLastCalledWith('thread', path)
  })

  it('opens any other file it mends in its own app', async () => {
    const openLink = vi.fn(async () => ({ ok: true as const, value: { did: 'opened' as const } }))
    ;(window as unknown as { sotto: { files: Record<string, unknown> } }).sotto.files.openLink = openLink
    inThread('[prototype](D:\\Watcher Audit\\.prototypes\\answers.html)')
    await userEvent.click(screen.getByRole('link', { name: 'Open D:\\Watcher Audit\\.prototypes\\answers.html' }))
    expect(openLink).toHaveBeenCalledWith({ threadId: 'thread', path: 'D:\\Watcher Audit\\.prototypes\\answers.html' })
  })

  it('leaves a link in code, a web page and an unlinked bracket as they were', () => {
    inThread('`[a](D:/My Docs/a.md)` and [site](https://example.com) and [see](the notes below) and [x](not a path.md) and [web](https:/example.com/My File.md)')
    expect(screen.getByText('[a](D:/My Docs/a.md)').tagName).toBe('CODE')
    expect(screen.getAllByRole('link').map(link => link.textContent)).toEqual(['site'])
  })

  it('opens in its own app, as any file does, while the Owl answer is off, and stays inert outside a thread', () => {
    owl.panel = false
    const { unmount } = inThread('[plan](/home/me/plan.md) and `README.md`')
    expect(screen.getByRole('link', { name: 'Open /home/me/plan.md' })).toBeInTheDocument()
    expect(screen.getAllByRole('link')).toHaveLength(1)
    unmount()
    owl.panel = true
    render(<MessageContent text="[plan](/home/me/plan.md)" />)
    expect(screen.queryByRole('link', { name: /plan\.md/u })).toBeNull()
  })
})

describe('file links in a thread', () => {
  it('reads file URLs, absolute, home and relative paths, and nothing with another scheme or on a network share', () => {
    expect(localFilePath('/Users/me/health/guides/Insulin%20Use.pdf')).toBe('/Users/me/health/guides/Insulin Use.pdf')
    expect(localFilePath('file:///Users/me/a%20b.pdf')).toBe('/Users/me/a b.pdf')
    expect(localFilePath('file:///C:/Users/me/a.pdf')).toBe('C:/Users/me/a.pdf')
    expect(localFilePath('/D:/Seduce%20Jensen/AGENTS.md')).toBe('D:/Seduce Jensen/AGENTS.md')
    expect(localFilePath('/C:\\Users\\me\\a.md')).toBe('C:\\Users\\me\\a.md')
    expect(localFilePath('C:\\Users\\me\\a.pdf')).toBe('C:\\Users\\me\\a.pdf')
    expect(localFilePath('~/Documents/a.pdf')).toBe('~/Documents/a.pdf')
    // Main drops a trailing location only when the path as written is not found.
    expect(localFilePath('src/main/index.ts:42')).toBe('src/main/index.ts:42')
    expect(localFilePath('notes.md:12')).toBe('notes.md:12')
    for (const raw of ['https://example.com', 'javascript:alert(1)', 'vscode://file/a', 'file://server/share/a', '#anchor', '//evil.example',
      '\\\\evil.example\\share\\a.pdf', '%5c%5cevil.example%5cshare', '%2f%2fevil.example/share', 'C:a.pdf', '', undefined]) expect(localFilePath(raw)).toBeNull()
  })

  it('opens a linked file in its own app on click or Enter and says why when it cannot', async () => {
    const user = userEvent.setup()
    const revealLink = vi.fn()
    const openLink = vi.fn(async () => ({ ok: false as const, error: { code: 'path-unavailable' as const, message: 'This file is not on the computer this thread runs on, or it has moved. Nothing was opened.' } }))
    ;(window as { sotto?: unknown }).sotto = { platform: 'darwin', files: { revealLink, openLink } }
    const { container } = render(<ThreadWebLinks threadId="thread" threadTitle="Thread"><MessageContent text="[Guide](</Users/me/health/guides/Guide.pdf>)" /></ThreadWebLinks>)
    const link = screen.getByRole('link', { name: 'Open /Users/me/health/guides/Guide.pdf' })
    expect(link).toHaveTextContent('Guide')
    expect(link).toHaveAttribute('title', 'Open /Users/me/health/guides/Guide.pdf')
    expect(link).not.toHaveAttribute('href')
    await user.click(link)
    expect(openLink).toHaveBeenCalledWith({ threadId: 'thread', path: '/Users/me/health/guides/Guide.pdf' })
    expect(await screen.findByText('This file is not on the computer this thread runs on, or it has moved. Nothing was opened.')).toBeInTheDocument()
    link.focus(); await user.keyboard('{Enter}')
    expect(openLink).toHaveBeenCalledTimes(2)
    expect(revealLink).not.toHaveBeenCalled()
    assertInert(container)
  })

  it('offers Open, the folder and the path on any file link\'s menu, and shows the file in its folder from there', async () => {
    const user = userEvent.setup()
    const revealLink = vi.fn(async () => ({ ok: true as const, value: {} }))
    const openLink = vi.fn(async () => ({ ok: true as const, value: { did: 'opened' as const } }))
    ;(window as { sotto?: unknown }).sotto = { platform: 'win32', files: { revealLink, openLink } }
    render(<ThreadWebLinks threadId="thread" threadTitle="Thread"><MessageContent text="[report](D:/Reports/out/q3-report.pdf)" /></ThreadWebLinks>)
    const link = screen.getByRole('link', { name: 'Open D:/Reports/out/q3-report.pdf' })
    fireEvent.contextMenu(link, { clientX: 20, clientY: 30 })
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Open', 'Show in File Explorer', 'Copy path'])
    await user.click(screen.getByRole('menuitem', { name: 'Show in File Explorer' }))
    expect(revealLink).toHaveBeenCalledWith({ threadId: 'thread', path: 'D:/Reports/out/q3-report.pdf' })
    link.focus(); await user.keyboard('{Shift>}{F10}{/Shift}')
    await user.click(screen.getByRole('menuitem', { name: 'Open' }))
    expect(openLink).toHaveBeenCalledWith({ threadId: 'thread', path: 'D:/Reports/out/q3-report.pdf' })
  })

  it('never offers to open a program: its link says it is shown in its folder, and says nothing was run', async () => {
    const user = userEvent.setup()
    // Main decides: it shows a program in its folder and answers that it did.
    const openLink = vi.fn(async () => ({ ok: true as const, value: { did: 'shown' as const } }))
    ;(window as { sotto?: unknown }).sotto = { platform: 'win32', files: { revealLink: vi.fn(), openLink } }
    render(<ThreadWebLinks threadId="thread" threadTitle="Thread"><MessageContent text="[the build script](D:/Reports/build-report.bat) and [setup](<D:/Reports/Setup Wizard.exe:3>)" /></ThreadWebLinks>)
    const link = screen.getByRole('link', { name: 'Show D:/Reports/build-report.bat in File Explorer' })
    expect(screen.getByRole('link', { name: 'Show D:/Reports/Setup Wizard.exe:3 in File Explorer' })).toBeInTheDocument()
    fireEvent.contextMenu(link, { clientX: 20, clientY: 30 })
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Show in File Explorer', 'Copy path'])
    await user.keyboard('{Escape}')
    await user.click(link)
    expect(await screen.findByText('build-report.bat is a program or script, so it was shown in its folder. Nothing was run.')).toBeInTheDocument()
  })

  it('shows a file on a paired host in Files, and offers Download rather than anything on this computer', async () => {
    const user = userEvent.setup()
    const revealLink = vi.fn(), openLink = vi.fn()
    const linkedFile = vi.fn(async () => ({ ok: false as const, error: { code: 'path-unavailable' as const, message: 'English from the host' } }))
    ;(window as { sotto?: unknown }).sotto = { platform: 'win32', files: { revealLink, openLink, linkedFile } }
    render(<ThreadWebLinks threadId="host:thread" threadTitle="Thread" onPairedHost><MessageContent text="[report](/home/zach/Projects/reports/out/q3-report.pdf)" /></ThreadWebLinks>)
    const link = screen.getByRole('link', { name: 'Show /home/zach/Projects/reports/out/q3-report.pdf in Files' })
    fireEvent.contextMenu(link, { clientX: 20, clientY: 30 })
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Show in Files', 'Download', 'Copy path'])
    await user.keyboard('{Escape}')
    await user.click(link)
    expect(linkedFile).toHaveBeenCalledWith({ threadId: 'host:thread', path: '/home/zach/Projects/reports/out/q3-report.pdf', want: 'place' })
    // The host's service answers in English; the window says the refusal in its own words.
    expect(await screen.findByText('This file is not on the computer this thread runs on, or it has moved. Nothing was opened.')).toBeInTheDocument()
    expect(openLink).not.toHaveBeenCalled()
    expect(revealLink).not.toHaveBeenCalled()
  })

  it('opens a file named by an inline-code path, and leaves other inline code alone', async () => {
    const user = userEvent.setup()
    const openLink = vi.fn(async () => ({ ok: true as const, value: { did: 'opened' as const } }))
    ;(window as { sotto?: unknown }).sotto = { platform: 'darwin', files: { revealLink: vi.fn(), openLink } }
    render(<ThreadWebLinks threadId="thread" threadTitle="Thread"><MessageContent text="Double-click `~/Developer/santa.mobileconfig`, then run `npm test` in `src`." /></ThreadWebLinks>)
    const link = screen.getByRole('link', { name: 'Open ~/Developer/santa.mobileconfig' })
    expect(link.tagName).toBe('CODE')
    await user.click(link)
    expect(openLink).toHaveBeenCalledWith({ threadId: 'thread', path: '~/Developer/santa.mobileconfig' })
    link.focus(); await user.keyboard('{Enter}')
    expect(openLink).toHaveBeenCalledTimes(2)
    expect(screen.getAllByRole('link')).toHaveLength(1)
  })

  it('leaves slash commands and inline code inside a link as they are', async () => {
    const user = userEvent.setup()
    const revealLink = vi.fn()
    ;(window as { sotto?: unknown }).sotto = { platform: 'darwin', files: { revealLink } }
    render(<ThreadWebLinks threadId="thread" threadTitle="Thread"><MessageContent text="Run `/review`, or read [`/etc/hosts`](https://example.com/x)." /></ThreadWebLinks>)
    expect(screen.getByText('/review').closest('[role=link], a')).toBeNull()
    const links = screen.getAllByRole('link')
    expect(links).toHaveLength(1)
    expect(links[0]).toHaveAttribute('href', 'https://example.com/x')
    await user.click(screen.getByText('/etc/hosts'))
    expect(revealLink).not.toHaveBeenCalled()
  })

  it('names File Explorer on Windows and the file manager on Linux, for a program it only shows', () => {
    ;(window as { sotto?: unknown }).sotto = { platform: 'win32', files: { revealLink: vi.fn() } }
    render(<ThreadWebLinks threadId="thread" threadTitle="Thread"><MessageContent text="[Guide](<C:\\Users\\me\\Guide.exe>)" /></ThreadWebLinks>)
    expect(screen.getByRole('link', { name: 'Show C:\\Users\\me\\Guide.exe in File Explorer' })).toBeInTheDocument()
    cleanup()
    ;(window as { sotto?: unknown }).sotto = { platform: 'linux', files: { revealLink: vi.fn() } }
    render(<ThreadWebLinks threadId="thread" threadTitle="Thread"><MessageContent text="[Guide](/home/me/Guide.sh)" /></ThreadWebLinks>)
    expect(screen.getByRole('link', { name: 'Show /home/me/Guide.sh in the file manager' })).toBeInTheDocument()
  })

  it('stays inert text while the Owl feature is off, as on stable', () => {
    owl.on = false
    try {
      const revealLink = vi.fn()
      ;(window as { sotto?: unknown }).sotto = { platform: 'darwin', files: { revealLink } }
      render(<ThreadWebLinks threadId="thread" threadTitle="Thread"><MessageContent text="[Guide](/Users/me/Guide.pdf)" /></ThreadWebLinks>)
      expect(screen.queryByRole('link')).toBeNull()
      expect(screen.getByText('Guide')).toBeInTheDocument()
      expect(revealLink).not.toHaveBeenCalled()
    } finally { owl.on = true }
  })
})

it('shows a skill a sent message names as the composer pill, and leaves code, paths and names the thread lacks as text', () => {
  const skills = new Map([['/ask-drake', { name: 'ask-drake', path: '/skills/ask-drake/SKILL.md', description: 'Check the Codex questions.', scope: 'user' as const }]])
  const text = '/ask-drake now, please.\n\n`/ask-drake` and /tmp/x and /other'
  const { container } = render(<SentSkillsContext.Provider value={skills}><MessageContent text={text} skills /></SentSkillsContext.Provider>)
  expect(screen.getAllByRole('img', { name: 'Skill ask-drake' })).toHaveLength(1)
  expect(container.querySelector('code')?.textContent).toBe('/ask-drake')
  expect(container.textContent).toContain('ask-drake now, please.')
  expect(container.textContent).toContain('/tmp/x and /other')
  expect(renderedPlainText(container.querySelector('.rich-message')!)).toBe('/ask-drake now, please.\n/ask-drake and /tmp/x and /other')
  cleanup()
  // A reply names skills as words.
  render(<SentSkillsContext.Provider value={skills}><MessageContent text={text} /></SentSkillsContext.Provider>)
  expect(screen.queryByRole('img', { name: 'Skill ask-drake' })).toBeNull()
})
