// @vitest-environment node
import { mkdtemp, readdir, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ClaudeActivity } from '../../../src/main/agents/providers/claude/claudeActivity'
import { CodexActivityProjection, codexItemSchema } from '../../../src/main/agents/providers/codex/codexActivity'
import { cursorActivities } from '../../../src/main/agents/cursorActivity'
import { ownServerActivities } from '../../../src/main/agents/ownServerAcpHost'
import { devinActivities } from '../../../src/main/agents/devinActivity'
import { grokActivities } from '../../../src/main/agents/grokActivity'
import { picturesIn, rasterTypeOf, rawOutputText, ThreadMediaStore, type MediaCapture } from '../../../src/main/agents/threadMedia'
import { AGENT_MAX_IMAGE_BYTES } from '../../../src/shared/agents'
import { agentActivitySignature } from '../../../src/shared/agentThreadDetail'
import { activitySummary } from '../../../src/shared/hostProtocol'
import { imageDimensions } from '../../../src/shared/imageDimensions'
import type { AgentActivity } from '../../../src/shared/agentActivity'
import type { AgentThread } from '../../../src/shared/agents'
import { pngHeader } from '../../fixtures/stagedImages'

/** A real 3x2 PNG unless a test asks for another size. */
const png = (width = 3, height = 2, salt = 0): Buffer => pngHeader(width, height, salt)
const b64 = (bytes: Buffer): string => bytes.toString('base64')

const folders: string[] = []
async function folder(): Promise<string> { const made = await mkdtemp(join(tmpdir(), 'sotto-thread-media-')); folders.push(made); return made }
afterEach(async () => { await Promise.all(folders.splice(0).map(made => rm(made, { recursive: true, force: true }))) })

describe('pictures in a tool result', () => {
  it('reads the MCP, ACP, Messages API and Codex data URL shapes, and nothing else', () => {
    const data = b64(png())
    expect(picturesIn([
      { type: 'text', text: '[Image: source: /tmp/x.png]' },
      { type: 'image', data, mimeType: 'image/png' },
      { type: 'content', content: { type: 'image', data, mimeType: 'image/jpeg' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/webp', data } },
      { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
      { type: 'inputImage', imageUrl: `data:image/gif;base64,${data}` },
      { type: 'inputImage', imageUrl: 'https://example.com/b.png' },
    ]).map(picture => picture.mimeType)).toEqual(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
    expect(picturesIn('just words')).toEqual([])
    expect(picturesIn(Array.from({ length: 12 }, () => ({ type: 'image', data, mimeType: 'image/png' })))).toHaveLength(8)
  })
})

describe('a picture\'s size from its header', () => {
  it('reads PNG, GIF, JPEG and WebP, and nothing it does not know', () => {
    expect(imageDimensions(png(1280, 800))).toEqual({ width: 1280, height: 800 })
    const gif = Buffer.from('GIF89a\x10\x00\x20\x00', 'latin1')
    expect(imageDimensions(gif)).toEqual({ width: 16, height: 32 })
    // A JPEG with an APP0 segment ahead of its SOF0: 640 wide, 480 high.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03, 0, 0, 0, 0, 0, 0])
    expect(imageDimensions(jpeg)).toEqual({ width: 640, height: 480 })
    const webp = Buffer.alloc(30); webp.write('RIFF', 0, 'ascii'); webp.write('WEBPVP8X', 8, 'ascii')
    webp.writeUIntLE(99, 24, 3); webp.writeUIntLE(49, 27, 3)
    expect(imageDimensions(webp)).toEqual({ width: 100, height: 50 })
    expect(imageDimensions(Buffer.from('not a picture'))).toBeUndefined()
  })
})

describe('the thread media store', () => {
  it('answers handles at once and keeps the bytes once, by digest', async () => {
    const directory = await folder()
    const store = new ThreadMediaStore(directory)
    await store.load()
    const [handle, again] = [store.capture([{ mimeType: 'image/png', data: b64(png()) }], 'tool'), store.capture([{ mimeType: 'image/png', data: b64(png()) }], 'tool')]
    expect(handle).toEqual([{ id: 'm0', digest: expect.stringMatching(/^[a-f0-9]{64}$/u), kind: 'image', mimeType: 'image/png', sizeBytes: 40, width: 3, height: 2, name: 'picture-1.png', source: 'tool' }])
    expect(again).toEqual(handle)
    await store.idle()
    expect((await readdir(join(directory, 'thread-media'))).filter(name => name.endsWith('.png'))).toHaveLength(1)
    const record = { media: handle } as AgentActivity
    expect(await store.read(record, 'm0')).toBe(`data:image/png;base64,${b64(png())}`)
    expect(await store.read(record, 'm1')).toBeNull()
    expect(await store.read(null, 'm0')).toBeNull()
  })

  it('answers a tile that asks before the picture reached the store, once it has', async () => {
    const store = new ThreadMediaStore(await folder())
    await store.load()
    const handle = store.capture([{ mimeType: 'image/png', data: b64(png(3, 2, 9)) }], 'tool')
    expect(await store.read({ media: handle } as AgentActivity, 'm0')).toBe(`data:image/png;base64,${b64(png(3, 2, 9))}`)
  })

  it('lets the oldest go as soon as a capture passes the limit, without waiting for upkeep', async () => {
    let now = 1
    const store = new ThreadMediaStore(await folder(), { now: () => now, keepBytes: 80 })
    await store.load()
    const first = store.capture([{ mimeType: 'image/png', data: b64(png(3, 2, 4)) }], 'tool'); now = 2
    store.capture([{ mimeType: 'image/png', data: b64(png(3, 2, 5)) }], 'tool'); now = 3
    store.capture([{ mimeType: 'image/png', data: b64(png(3, 2, 6)) }], 'tool')
    await expect.poll(() => store.read({ media: first } as AgentActivity, 'm0')).toBeNull()
  })

  it('refuses a picture that is not the type it claims, is not one of the four types, or is too large', async () => {
    const store = new ThreadMediaStore(await folder())
    await store.load()
    expect(store.capture([
      { mimeType: 'image/jpeg', data: b64(png()) },
      { mimeType: 'image/svg+xml', data: b64(Buffer.from('<svg/>')) },
      { mimeType: 'image/png', data: 'A'.repeat(14 * 1024 * 1024) },
    ], 'tool')).toEqual([])
  })

  it('keeps the newest pictures within its limit, and lets every one go when history is turned off', async () => {
    const directory = await folder()
    let now = 1
    const store = new ThreadMediaStore(directory, { now: () => now, keepBytes: 80 })
    await store.load()
    const first = store.capture([{ mimeType: 'image/png', data: b64(png(3, 2, 1)) }], 'tool'); now = 2
    const second = store.capture([{ mimeType: 'image/png', data: b64(png(3, 2, 2)) }], 'tool'); now = 3
    const third = store.capture([{ mimeType: 'image/png', data: b64(png(3, 2, 3)) }], 'tool')
    await store.idle(); await store.sweep()
    expect(await store.read({ media: first } as AgentActivity, 'm0')).toBeNull()
    expect(await store.read({ media: second } as AgentActivity, 'm0')).not.toBeNull()
    expect(await store.read({ media: third } as AgentActivity, 'm0')).not.toBeNull()
    // A restart reads what was kept.
    const reopened = new ThreadMediaStore(directory, { now: () => now, keepBytes: 80 })
    await reopened.load()
    expect(await reopened.read({ media: third } as AgentActivity, 'm0')).not.toBeNull()
    await reopened.clear()
    expect(await reopened.read({ media: third } as AgentActivity, 'm0')).toBeNull()
  })

  it('holds pictures in memory alone while history is off', async () => {
    const directory = await folder()
    const store = new ThreadMediaStore(directory, { historyEnabled: () => false })
    await store.load()
    const handle = store.capture([{ mimeType: 'image/png', data: b64(png()) }], 'tool')
    await store.idle()
    expect(await readdir(directory)).not.toContain('thread-media.json')
    expect(await store.read({ media: handle } as AgentActivity, 'm0')).not.toBeNull()
  })
})

describe('capture where the adapters read a tool result', () => {
  const picture = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64(png()) } }
  const toolUse = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'shot', name: 'mcp__sotto_browser__screenshot', input: {} }] } }
  const toolResult = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'shot', content: [{ type: 'text', text: 'Took a screenshot.' }, picture] }] } }

  it('puts Claude Code\'s tool result pictures on the row, and none without the feature', async () => {
    const store = new ThreadMediaStore(await folder())
    await store.load()
    const projector = new ClaudeActivity(undefined, store.capture)
    const rows = projector.apply(projector.apply([], toolUse, 'turn', undefined, '/repo', true), toolResult, 'turn', undefined, '/repo', true)
    const row = rows.find(record => record.id === 'claude-tool-shot')!
    expect(row.output).toBe('Took a screenshot.')
    expect(row.media).toEqual([expect.objectContaining({ id: 'm0', mimeType: 'image/png', width: 3, height: 2, source: 'tool' })])
    const off = new ClaudeActivity()
    expect(off.apply(off.apply([], toolUse, 'turn', undefined, '/repo', true), toolResult, 'turn', undefined, '/repo', true).find(record => record.id === 'claude-tool-shot')!.media).toBeUndefined()
  })

  it('keeps a row\'s pictures when the result is read again, without capturing again', async () => {
    const store = new ThreadMediaStore(await folder())
    await store.load()
    let captures = 0
    const projector = new ClaudeActivity(undefined, (pictures, source) => { captures += 1; return store.capture(pictures, source) })
    const once = projector.apply(projector.apply([], toolUse, 'turn', undefined, '/repo', true), toolResult, 'turn', undefined, '/repo', true)
    const twice = projector.apply(once, toolResult, 'turn', undefined, '/repo', true)
    expect(captures).toBe(1)
    expect(twice.find(record => record.id === 'claude-tool-shot')!.media).toEqual(once.find(record => record.id === 'claude-tool-shot')!.media)
  })

  it('puts a finished Codex MCP call\'s pictures on its row', async () => {
    const store = new ThreadMediaStore(await folder())
    await store.load()
    const thread: AgentThread = { id: 't', projectId: 'p', title: 'T', modelId: 'm', status: 'running', requests: [], messages: [] }
    const projection = new CodexActivityProjection(() => 1_000, store.capture)
    const item = { id: 'call', type: 'mcpToolCall', status: 'completed', server: 'sotto_browser', tool: 'screenshot', result: { content: [{ type: 'text', text: 'ok' }, { type: 'image', data: b64(png()), mimeType: 'image/png' }] } }
    projection.item(thread, codexItemSchema.parse(item), { turnId: 'turn', phase: 'completed' })
    expect(thread.activities?.[0]?.media).toEqual([expect.objectContaining({ id: 'm0', mimeType: 'image/png' })])
    // Running, it has no result to read.
    const running = new CodexActivityProjection(() => 1_000, store.capture)
    const other: AgentThread = { ...thread, activities: undefined }
    running.item(other, codexItemSchema.parse({ ...item, status: 'inProgress', result: null }), { turnId: 'turn', phase: 'started' })
    expect(other.activities?.[0]?.media).toBeUndefined()
  })
})

describe('a picture Codex looked at', () => {
  const thread = (): AgentThread => ({ id: 't', projectId: 'p', title: 'T', modelId: 'm', status: 'running', requests: [], messages: [] })

  it('reads the file `view_image` names, once, onto a View image step that names it', async () => {
    const directory = await folder()
    const store = new ThreadMediaStore(directory); await store.load()
    const path = join(directory, 'shot.png'); await writeFile(path, png(800, 600))
    let reads = 0
    const changes: string[] = []
    const projection = new CodexActivityProjection(() => 1_000, store.capture, (file, source) => { reads += 1; return store.captureFile(file, source) }, threadId => { changes.push(threadId) })
    const conversation = thread()
    const viewed = codexItemSchema.parse({ id: 'view', type: 'imageView', path })
    projection.item(conversation, viewed, { turnId: 'turn', phase: 'completed' })
    expect(conversation.activities?.[0]).toEqual(expect.objectContaining({ kind: 'tool', status: 'completed', title: 'View image', changes: [{ path, kind: 'read' }] }))
    // Read again before the first read lands: still one read.
    projection.item(conversation, viewed, { turnId: 'turn', phase: 'history' })
    await expect.poll(() => conversation.activities?.[0]?.media?.length ?? 0).toBe(1)
    expect(conversation.activities![0]!.media![0]).toEqual(expect.objectContaining({ width: 800, height: 600, source: 'tool' }))
    expect(changes).toEqual(['t'])
    projection.item(conversation, viewed, { turnId: 'turn', phase: 'history' })
    expect(reads).toBe(1)
    expect(await store.read(conversation.activities![0]!, 'm0')).toBe(`data:image/png;base64,${b64(png(800, 600))}`)
  })

  it('looks for a file that held no picture once, however often the step is read again', async () => {
    const directory = await folder()
    const store = new ThreadMediaStore(directory); await store.load()
    let reads = 0
    const projection = new CodexActivityProjection(() => 1_000, store.capture, async (file, source) => { reads += 1; return store.captureFile(file, source) })
    const conversation = thread()
    const viewed = codexItemSchema.parse({ id: 'view', type: 'imageView', path: join(directory, 'gone.png') })
    projection.item(conversation, viewed, { turnId: 'turn', phase: 'completed' })
    await expect.poll(() => reads).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 0))
    projection.item(conversation, viewed, { turnId: 'turn', phase: 'history' })
    projection.item(conversation, viewed, { turnId: 'turn', phase: 'history' })
    expect(reads).toBe(1)
    expect(conversation.activities?.[0]?.media).toBeUndefined()
  })

  it('reads no relative path and no running step, and is no step at all without the feature', async () => {
    const store = new ThreadMediaStore(await folder()); await store.load()
    let reads = 0
    const projection = new CodexActivityProjection(() => 1_000, store.capture, async (file, source) => { reads += 1; return store.captureFile(file, source) })
    const relative = thread()
    projection.item(relative, codexItemSchema.parse({ id: 'view', type: 'imageView', path: 'shot.png' }), { turnId: 'turn', phase: 'completed' })
    const running = thread()
    projection.item(running, codexItemSchema.parse({ id: 'view', type: 'imageView', status: 'inProgress', path: '/repo/shot.png' }), { turnId: 'turn', phase: 'started' })
    expect([relative, running].map(each => each.activities?.[0]?.title)).toEqual(['View image', 'View image'])
    expect(reads).toBe(0)
    const off = thread()
    new CodexActivityProjection(() => 1_000).item(off, codexItemSchema.parse({ id: 'view', type: 'imageView', path: '/repo/shot.png' }), { turnId: 'turn', phase: 'completed' })
    expect(off.activities).toBeUndefined()
  })
})

describe('a Codex Computer Use screenshot', () => {
  it('lands on the Computer Use step as a handle: node_repl hands it back as MCP image content (`nodeRepl.emitImage`)', async () => {
    const store = new ThreadMediaStore(await folder()); await store.load()
    const thread: AgentThread = { id: 't', projectId: 'p', title: 'T', modelId: 'm', status: 'running', requests: [], messages: [] }
    const data = b64(png(1280, 800))
    const item = { id: 'cu', type: 'mcpToolCall', status: 'completed', server: 'node_repl', tool: 'js', arguments: { code: 'await nodeRepl.emitImage(await sky.screenshot())' },
      result: { content: [{ type: 'text', text: 'Script completed' }, { type: 'image', data, mimeType: 'image/png' }] } }
    new CodexActivityProjection(() => 1_000, store.capture).item(thread, codexItemSchema.parse(item), { turnId: 'turn', phase: 'completed' })
    const row = thread.activities![0]!
    expect(row.title).toBe('Computer Use')
    expect(row.output).toBe('Script completed')
    expect(row.media).toEqual([expect.objectContaining({ mimeType: 'image/png', width: 1280, height: 800, source: 'tool' })])
    expect(JSON.stringify(row)).not.toContain(data)
  })
})

describe('an image Codex generates', () => {
  const thread = (): AgentThread => ({ id: 't', projectId: 'p', title: 'T', modelId: 'm', status: 'running', requests: [], messages: [] })
  const started = { id: 'gen', type: 'imageGeneration', status: 'inProgress', revisedPrompt: null }

  it('shows a running image step with no picture, then the picture its result carries', async () => {
    const store = new ThreadMediaStore(await folder()); await store.load()
    const projection = new CodexActivityProjection(() => 1_000, store.capture)
    const conversation = thread()
    projection.item(conversation, codexItemSchema.parse(started), { turnId: 'turn', phase: 'started' })
    expect(conversation.activities?.[0]).toEqual(expect.objectContaining({ kind: 'tool', status: 'running', title: 'Image', generates: 'image' }))
    expect(conversation.activities?.[0]?.media).toBeUndefined()
    const data = b64(png(1024, 768))
    projection.item(conversation, codexItemSchema.parse({ ...started, status: 'completed', result: data, revisedPrompt: 'An owl at an easel\nunder the stars', savedPath: '/nowhere/owl.png' }), { turnId: 'turn', phase: 'completed' })
    const row = conversation.activities![0]!
    expect(row).toEqual(expect.objectContaining({ status: 'completed', title: 'Image: An owl at an easel', generates: 'image' }))
    expect(row.media).toEqual([expect.objectContaining({ id: 'm0', mimeType: 'image/png', width: 1024, height: 768, source: 'generated' })])
    // The bytes went to the store; the record names them.
    expect(JSON.stringify(row)).not.toContain(data)
    expect(await store.read(row, 'm0')).toBe(`data:image/png;base64,${data}`)
  })

  it('reads the file Codex saved when the item carries no bytes, once, and says the record changed', async () => {
    const directory = await folder()
    const store = new ThreadMediaStore(directory); await store.load()
    const path = join(directory, 'owl.png'); await writeFile(path, png(640, 480))
    let reads = 0
    const changes: string[] = []
    const projection = new CodexActivityProjection(() => 1_000, store.capture, (file, source) => { reads += 1; return store.captureFile(file, source) }, threadId => { changes.push(threadId) })
    const conversation = thread()
    const done = codexItemSchema.parse({ ...started, status: 'completed', fileId: 'file_1', savedPath: path })
    projection.item(conversation, done, { turnId: 'turn', phase: 'completed' })
    // Read again before the first read lands: still one read.
    projection.item(conversation, done, { turnId: 'turn', phase: 'history' })
    await expect.poll(() => conversation.activities?.[0]?.media?.length ?? 0).toBe(1)
    expect(conversation.activities![0]!.media![0]).toEqual(expect.objectContaining({ width: 640, height: 480, source: 'generated' }))
    expect(changes).toEqual(['t'])
    projection.item(conversation, done, { turnId: 'turn', phase: 'history' })
    expect(reads).toBe(1)
  })

  it('is no step at all without the feature, and a failed generation says why with no picture', async () => {
    const off = new CodexActivityProjection(() => 1_000)
    const conversation = thread()
    off.item(conversation, codexItemSchema.parse({ ...started, status: 'completed', result: b64(png()) }), { turnId: 'turn', phase: 'completed' })
    expect(conversation.activities).toBeUndefined()
    const store = new ThreadMediaStore(await folder()); await store.load()
    const on = new CodexActivityProjection(() => 1_000, store.capture)
    const failed = thread()
    on.item(failed, codexItemSchema.parse({ ...started, status: 'failed', result: '', failure: { type: 'usageLimitExceeded', limitId: 'images', resetsAt: 1 } }), { turnId: 'turn', phase: 'completed' })
    expect(failed.activities?.[0]).toEqual(expect.objectContaining({ status: 'failed', generates: 'image', error: 'Codex reached its image limit, so no image was made. Try again when the limit resets.' }))
    expect(failed.activities?.[0]?.media).toBeUndefined()
    // A failure Sotto does not know still reads, and still says what to do.
    const other = thread()
    on.item(other, codexItemSchema.parse({ ...started, status: 'failed', failure: { type: 'somethingNew', detail: 'x' } }), { turnId: 'turn', phase: 'completed' })
    expect(other.activities?.[0]?.error).toBe('Codex could not make the image. Ask for it again to try once more.')
  })

  it('reads the saved file for a fork reading the same item at the same time, so both get the picture', async () => {
    const directory = await folder()
    const store = new ThreadMediaStore(directory); await store.load()
    const path = join(directory, 'owl.png'); await writeFile(path, png(640, 480))
    const projection = new CodexActivityProjection(() => 1_000, store.capture, store.captureFile)
    const original = thread(), fork = { ...thread(), id: 'fork' }
    const done = codexItemSchema.parse({ ...started, status: 'completed', fileId: 'file_1', savedPath: path })
    projection.item(original, done, { turnId: 'turn', phase: 'history' })
    projection.item(fork, done, { turnId: 'turn', phase: 'history' })
    await expect.poll(() => [original, fork].map(each => each.activities?.[0]?.media?.length ?? 0)).toEqual([1, 1])
  })
})

describe('a picture read from a file', () => {
  it('takes its type from its own bytes and refuses what is missing, not a picture, or too large', async () => {
    const directory = await folder()
    const store = new ThreadMediaStore(directory); await store.load()
    const named = join(directory, 'really-a-png.jpg'); await writeFile(named, png())
    expect(await store.captureFile(named, 'generated')).toEqual([expect.objectContaining({ mimeType: 'image/png', name: 'picture-1.png' })])
    expect(await store.captureFile(join(directory, 'missing.png'), 'generated')).toEqual([])
    const text = join(directory, 'text.png'); await writeFile(text, 'hello')
    expect(await store.captureFile(text, 'generated')).toEqual([])
    const huge = join(directory, 'huge.png'); await writeFile(huge, png()); await truncate(huge, AGENT_MAX_IMAGE_BYTES + 1)
    expect(await store.captureFile(huge, 'generated')).toEqual([])
    expect(await store.captureFile(directory, 'generated')).toEqual([])
    expect(rasterTypeOf(Buffer.from('GIF89a'))).toBe('image/gif')
  })
})

describe('capture in an ACP tool step', () => {
  const content = [{ type: 'content', content: { type: 'text', text: 'Took a screenshot.' } }, { type: 'content', content: { type: 'image', data: b64(png()), mimeType: 'image/png' } }]
  const context = { turnId: 'turn', cwd: '/repo' }
  const projections: [string, (update: Record<string, unknown>, previous: readonly AgentActivity[], capture?: MediaCapture) => AgentActivity[]][] = [
    ['Grok Build', (update, previous, capture) => grokActivities(update, context, previous, true, {}, capture)],
    ['Devin', (update, previous, capture) => devinActivities(update, context, previous, true, capture)],
    ['DeepSeek Harness', (update, previous, capture) => ownServerActivities('deepseek', update, context, previous, true, capture)],
    ['Hermes', (update, previous, capture) => ownServerActivities('hermes', update, context, previous, true, capture)],
    ['Cursor', (update, previous, capture) => cursorActivities(update, { ...context, key: 'shot' }, previous, true, capture)],
  ]

  it.each(projections)('%s captures a step\'s pictures once, keeps them through later updates, and captures nothing without the feature', async (_name, project) => {
    const store = new ThreadMediaStore(await folder())
    await store.load()
    let captures = 0
    const capture: MediaCapture = (pictures, source) => { captures += 1; return store.capture(pictures, source) }
    const started = project({ sessionUpdate: 'tool_call', toolCallId: 'shot', title: 'screenshot', kind: 'other', status: 'in_progress' }, [], capture)
    expect(started[0]?.media).toBeUndefined()
    const done = project({ sessionUpdate: 'tool_call_update', toolCallId: 'shot', status: 'completed', content }, started, capture)
    expect(done[0]?.media).toEqual([expect.objectContaining({ id: 'm0', mimeType: 'image/png', width: 3, height: 2, source: 'tool' })])
    const again = project({ sessionUpdate: 'tool_call_update', toolCallId: 'shot', status: 'completed', content }, done, capture)
    expect(captures).toBe(1)
    expect(again[0]?.media).toEqual(done[0]?.media)
    // A later update with no pictures of its own keeps the step's.
    expect(project({ sessionUpdate: 'tool_call_update', toolCallId: 'shot', status: 'completed', title: 'Screenshot' }, again, capture)[0]?.media).toEqual(done[0]?.media)
    expect(project({ sessionUpdate: 'tool_call_update', toolCallId: 'shot', status: 'completed', content }, started)[0]?.media).toBeUndefined()
  })

  it.each(projections)('%s captures a picture the tool added as it ran, keeping the first one\'s handle', async (_name, project) => {
    const store = new ThreadMediaStore(await folder())
    await store.load()
    const second = { type: 'content', content: { type: 'image', data: b64(png(4, 4, 1)), mimeType: 'image/png' } }
    const first = project({ sessionUpdate: 'tool_call', toolCallId: 'shot', title: 'screenshot', kind: 'other', status: 'in_progress', content }, [], store.capture)
    const both = project({ sessionUpdate: 'tool_call_update', toolCallId: 'shot', status: 'completed', content: [...content, second] }, first, store.capture)
    expect(both[0]?.media?.map(handle => [handle.digest, handle.width])).toEqual([[first[0]!.media![0]!.digest, 3], [expect.any(String), 4]])
  })
})

describe('a tool\'s raw output as words', () => {
  it('leaves every picture\'s bytes out, in the MCP and Messages API shapes, and keeps the rest', () => {
    const data = b64(png())
    const text = rawOutputText({ content: [{ type: 'text', text: 'Took a screenshot.' }, { type: 'image', data, mimeType: 'image/png' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] })
    expect(text).not.toContain(data)
    expect(JSON.parse(text)).toEqual({ content: [{ type: 'text', text: 'Took a screenshot.' }, { type: 'image', mimeType: 'image/png' }, { type: 'image', source: { type: 'base64', media_type: 'image/png' } }] })
    expect(rawOutputText('plain')).toBe('plain')
  })

  it('keeps a Grok or Devin step\'s output free of the picture when its words come only from the raw output', () => {
    const data = b64(png())
    const update = { sessionUpdate: 'tool_call_update', toolCallId: 'shot', status: 'completed', content: [{ type: 'content', content: { type: 'image', data, mimeType: 'image/png' } }], rawOutput: { content: [{ type: 'image', data, mimeType: 'image/png' }] } }
    expect(grokActivities(update, { turnId: 'turn', cwd: '/repo' })[0]?.output).not.toContain(data)
    expect(devinActivities(update, { turnId: 'turn', cwd: '/repo' })[0]?.output).not.toContain(data)
  })
})

describe('a record\'s pictures on the detail stream and the phone', () => {
  const base: AgentActivity = { id: 'a', turnId: 't', sequence: 0, kind: 'tool', status: 'completed', title: 'Screenshot' }
  const media = [{ id: 'm0', digest: 'a'.repeat(64), kind: 'image' as const, mimeType: 'image/png' as const, sizeBytes: 40, name: 'picture-1.png', source: 'tool' as const }]
  it('changes the record\'s signature when it gains a picture', () => {
    expect(agentActivitySignature({ ...base, media })).not.toBe(agentActivitySignature(base))
  })
  it('keeps the handles, never bytes, in the summary the phone is sent', () => {
    expect(activitySummary({ ...base, output: 'words', media })).toEqual({ ...base, media })
  })
  it('tells the phone a step makes an image, so it can play the owl while it runs', () => {
    expect(activitySummary({ ...base, status: 'running', generates: 'image' })).toEqual({ ...base, status: 'running', generates: 'image' })
    expect(agentActivitySignature({ ...base, generates: 'image' })).not.toBe(agentActivitySignature(base))
  })
})

describe('a picture file that grows while it is read', () => {
  it('is refused rather than read past the size it had', async () => {
    const directory = await folder()
    const store = new ThreadMediaStore(directory); await store.load()
    const path = join(directory, 'growing.png'); await writeFile(path, png())
    const { open } = await import('node:fs/promises')
    const real = (await open(path, 'r'))
    const prototype = Object.getPrototypeOf(real) as { read: (buffer: Buffer, offset: number, length: number) => Promise<{ bytesRead: number }> }
    await real.close()
    const read = prototype.read
    // The file gains a byte after its size was taken: the read returns one more than the size said.
    prototype.read = async (buffer, offset, length) => { Buffer.concat([png(), Buffer.from([0])]).copy(buffer, offset); return { bytesRead: length } }
    // What was read is a picture; only its growing makes it refused.
    try { expect(await store.captureFile(path, 'generated')).toEqual([]) } finally { prototype.read = read }
    expect(await store.captureFile(path, 'generated')).toHaveLength(1)
  })
})
