// @vitest-environment node
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentActivity } from '../../../src/shared/agentActivity'
import { antigravitySwarmBoardSchema } from '../../../src/shared/antigravitySwarm'
import { extractAcpSwarmFallback, extractBoardMentions, isBoardDoneMessage, readAntigravitySwarmBoard, readAntigravitySwarmImage, scrubBoardMessagePaths } from '../../../src/main/agents/antigravitySwarm'

// Minimal valid 1x1 PNG raster image (magic header + IHDR + IDAT + IEND).
const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function makeAppData(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sotto-agy-swarm-'))
  roots.push(dir)
  return dir
}

describe('antigravitySwarm', () => {
  it('extracts mentions and [done] markers from board posts', () => {
    expect(extractBoardMentions('@parser @verifier @#ui check @all and @parser again')).toEqual(['parser', 'verifier', '#ui', 'all'])
    expect(isBoardDoneMessage('@coordinator [done] All tests pass')).toBe(true)
    expect(isBoardDoneMessage('[done] Finished cleanly')).toBe(true)
    expect(isBoardDoneMessage('@parser working on it\n[done] not on first line')).toBe(false)
  })

  it('parses disk swarm files (swarm.json, members.json, plan.json, board.jsonl) with real Antigravity shapes', async () => {
    const appData = await makeAppData()
    const convId = '13b161ed-39d5-4476-b680-e107b759ef26'
    const workerConv = 'd45b28bc-30fb-4e1f-9d5b-4786bcd9351a'
    const swarmDir = join(appData, 'brain', convId, '.system_generated', 'swarm')
    const workerDir = join(appData, 'brain', workerConv)
    await mkdir(swarmDir, { recursive: true })
    await mkdir(workerDir, { recursive: true })

    const shotPath = join(workerDir, 'step-01.png')
    await writeFile(shotPath, VALID_PNG)

    await writeFile(join(swarmDir, 'swarm.json'), JSON.stringify({
      version: 1,
      backend: 'local',
      swarm_id: convId,
      created_at: '2026-11-30T10:00:00Z',
    }), 'utf8')

    await writeFile(join(swarmDir, 'members.json'), JSON.stringify({
      title: 'Milestone 5 City Physics',
      channels: {
        main: { topic: 'Cross-area decisions' },
        gpu: { topic: 'WebGPU shaders' },
      },
      members: {
        coordinator: {
          conversation_id: convId,
          role: 'coordinator',
          phase: 'RUNNING',
          desired_state: 'RUNNING',
          wake_mode: 'mentions',
          workspace_mode: 'inherit',
          killed: false,
          applied_model: 'gemini-4-neon-high',
          last_read_seq: 3,
        },
        solver: {
          conversation_id: 'aaaa1111-2222-3333-4444-555566667777',
          role: 'worker',
          phase: 'RUNNING',
          desired_state: 'RUNNING',
          wake_mode: 'working',
          workspace_mode: 'share',
          killed: false,
          applied_model: 'gemini-4-neon-xhigh',
          last_read_seq: 2,
          channels: ['gpu'],
        },
        verifier: {
          conversation_id: workerConv,
          role: 'worker',
          phase: 'RUNNING',
          desired_state: 'RUNNING',
          wake_mode: 'mentions',
          workspace_mode: 'inherit',
          killed: false,
          applied_model: 'gemini-4-neon-high',
          last_read_seq: 3,
        },
        legacy: {
          conversation_id: 'bbbb1111-2222-3333-4444-555566667777',
          role: 'worker',
          phase: 'KILLED',
          desired_state: 'KILLED',
          wake_mode: 'working',
          workspace_mode: 'inherit',
          killed: true,
          model: 'gemini-4-neon-high',
        },
      },
    }), 'utf8')

    await writeFile(join(swarmDir, 'plan.json'), JSON.stringify({
      goal: {
        title: 'Build city physics and verify at 60 fps',
        line: 'WebGPU solver plus visual verification pass.',
      },
      tasks: {
        solver: 'Write WGSL broadphase and AVBD contact solver',
        verifier: 'Capture RTX verification screenshots',
      },
      threads: [
        { id: 't-gpu', title: 'GPU Solver', goal: 'Reach 60 fps on 10k bodies.', tasks: ['solver'] },
        { id: 't-proof', title: 'Visual Proof', goal: 'Verify zero floating chunks.', tasks: ['verifier'] },
      ],
    }), 'utf8')

    await writeFile(join(swarmDir, 'board.jsonl'), [
      JSON.stringify({ seq: 1, agent: 'coordinator', text: '@solver Build broadphase and AVBD solver.', time: '2026-11-30 10:00:05', kind: 'brief', channel: 'gpu' }),
      'not valid json line that was flushed mid-write',
      JSON.stringify({ seq: 2, agent: 'solver', text: '@verifier Ready for first pass.', time: '2026-11-30 10:02:10', channel: 'gpu' }),
      JSON.stringify({ seq: 3, agent: 'verifier', text: `@coordinator [done] Verified 60 fps.\nScreenshot: ${shotPath} | Settled 10k bodies at 60 fps`, time: '2026-11-30 10:05:00' }),
    ].join('\n'), 'utf8')

    const board = await readAntigravitySwarmBoard({ threadId: 't-1', appData, conversationId: convId })
    expect(board.source).toBe('disk')
    expect(board.title).toBe('Milestone 5 City Physics')
    expect(board.swarmId).toBe(convId)
    expect(board.goal).toEqual({
      title: 'Build city physics and verify at 60 fps',
      line: 'WebGPU solver plus visual verification pass.',
    })
    expect(board.counts).toEqual({ total: 4, workers: 3, working: 1, waiting: 2, stopped: 0, killed: 1 })
    expect(board.members.map(m => [m.name, m.role, m.state])).toEqual([
      ['coordinator', 'coordinator', 'waiting'],
      ['solver', 'worker', 'working'],
      ['verifier', 'worker', 'waiting'],
      ['legacy', 'worker', 'killed'],
    ])
    expect(board.members.find(m => m.name === 'solver')).toMatchObject({
      model: 'gemini-4-neon-xhigh',
      workspaceMode: 'share',
      task: 'Write WGSL broadphase and AVBD contact solver',
      channels: ['gpu'],
    })
    expect(board.groups).toEqual([
      { id: 't-gpu', title: 'GPU Solver', goal: 'Reach 60 fps on 10k bodies.', tasks: ['solver'], status: 'working' },
      { id: 't-proof', title: 'Visual Proof', goal: 'Verify zero floating chunks.', tasks: ['verifier'], status: 'done' },
    ])
    expect(board.totalMessages).toBe(3)
    expect(board.messages[0]).toMatchObject({ seq: 1, agent: 'coordinator', kind: 'brief', channel: 'gpu', mentions: ['solver'] })
    expect(board.messages[2]).toMatchObject({ seq: 3, agent: 'verifier', isDone: true, mentions: ['coordinator'] })
    expect(board.screenshots).toHaveLength(1)
    expect(board.screenshots[0]).toMatchObject({
      seq: 3,
      agent: 'verifier',
      caption: 'Settled 10k bodies at 60 fps',
      fileName: 'step-01.png',
      available: true,
    })
    // Raw host filesystem path must never leak into the board JSON or message text (SBB-2955-B1).
    expect(board.messages[2]?.text).toContain('Screenshot: step-01.png | Settled 10k bodies at 60 fps')
    expect(board.messages[2]?.text).not.toContain(workerDir)
    expect(board.messages[2]?.text).not.toContain(appData)
    expect(JSON.stringify(board)).not.toContain(workerDir)
    expect(JSON.stringify(board)).not.toContain(workerDir.replaceAll('\\', '\\\\'))
    expect(() => antigravitySwarmBoardSchema.parse(board)).not.toThrow()

    const image = await readAntigravitySwarmImage(appData, convId, board.screenshots[0]!.id)
    expect(image).not.toBeNull()
    expect(image?.mimeType).toBe('image/png')
    expect(image?.width).toBe(1)
    expect(image?.height).toBe(1)
    expect(image?.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
  })

  it('blocks path traversal, unrelated brain conversations, symlinks, and non-raster files in timeline screenshots', async () => {
    const appData = await makeAppData()
    const convId = 'aaaa1111-1111-1111-1111-111111111111'
    const memberConv = 'bbbb2222-2222-2222-2222-222222222222'
    const otherConv = 'cccc3333-3333-3333-3333-333333333333'
    const swarmDir = join(appData, 'brain', convId, '.system_generated', 'swarm')
    const memberDir = join(appData, 'brain', memberConv)
    const otherDir = join(appData, 'brain', otherConv)
    await mkdir(swarmDir, { recursive: true })
    await mkdir(memberDir, { recursive: true })
    await mkdir(otherDir, { recursive: true })

    // Outside brain (e.g. secret token file masquerading as PNG bytes)
    const secretFile = join(appData, 'acp_token.png')
    await writeFile(secretFile, VALID_PNG)
    // Unrelated conversation inside brain
    const otherShot = join(otherDir, 'other.png')
    await writeFile(otherShot, VALID_PNG)
    // Non-raster SVG disguised with .png extension inside member folder
    const fakeSvg = join(memberDir, 'fake.png')
    await writeFile(fakeSvg, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')
    // Path traversal escaping member folder into appData
    const traversalPath = join(memberDir, '..', '..', 'acp_token.png')
    // Symlink inside member folder pointing outside brain (best-effort on Windows without symlink privileges)
    const symlinkPath = join(memberDir, 'link.png')
    let symlinkCreated = false
    try {
      await symlink(secretFile, symlinkPath)
      symlinkCreated = true
    } catch { /* Windows unprivileged environments may refuse symlinks. */ }

    await writeFile(join(swarmDir, 'members.json'), JSON.stringify({
      members: {
        coordinator: { conversation_id: convId, role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
        worker: { conversation_id: memberConv, role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
      },
    }), 'utf8')

    const lines = [
      `Screenshot: ${secretFile} | Outside brain secret`,
      `Screenshot: ${otherShot} | Unrelated conversation`,
      `Screenshot: ${fakeSvg} | Disguised SVG`,
      `Screenshot: ${traversalPath} | Traversal attempt`,
      ...(symlinkCreated ? [`Screenshot: ${symlinkPath} | Symlink escape`] : []),
    ]
    await writeFile(join(swarmDir, 'board.jsonl'), JSON.stringify({
      seq: 1,
      agent: 'worker',
      text: lines.join('\n'),
      time: '2026-11-30 10:00:00',
    }), 'utf8')

    const board = await readAntigravitySwarmBoard({ threadId: 't-sec', appData, conversationId: convId })
    expect(board.screenshots.length).toBe(lines.length)
    for (const shot of board.screenshots) {
      expect(shot.available, shot.caption).toBe(false)
      expect(await readAntigravitySwarmImage(appData, convId, shot.id), shot.caption).toBeNull()
    }
    // Invalid screenshot IDs are always rejected.
    expect(await readAntigravitySwarmImage(appData, convId, '../etc/passwd')).toBeNull()
  })

  it('reconstructs live swarm state from ACP tool calls when disk files are not yet present', async () => {
    const activities: AgentActivity[] = [
      {
        id: 'a1', turnId: 'u1', sequence: 1, kind: 'tool', status: 'completed', title: 'Run swarm',
        text: JSON.stringify({ action: 'title', title: 'Parser refactor' }),
      },
      {
        id: 'a2', turnId: 'u1', sequence: 2, kind: 'tool', status: 'completed', title: 'Run swarm',
        text: JSON.stringify({ action: 'add', name: 'parser', brief: 'Rewrite lexer and parser.', model: 'gemini-4-neon-high', workspace: 'share' }),
      },
      {
        id: 'a3', turnId: 'u1', sequence: 3, kind: 'tool', status: 'completed', title: 'Run swarm',
        text: JSON.stringify({ action: 'add', name: 'shard', tasks: ['File A', 'File B'], brief: 'Check both files.' }),
      },
      {
        id: 'a4', turnId: 'u1', sequence: 4, kind: 'tool', status: 'completed', title: 'Run post_message',
        text: JSON.stringify({ text: '@parser Focus on zero-copy slicing.' }),
      },
      {
        id: 'a5', turnId: 'u1', sequence: 5, kind: 'tool', status: 'completed', title: 'Run swarm',
        text: JSON.stringify({ action: 'kill', name: 'shard-2' }),
      },
    ]

    const fallback = extractAcpSwarmFallback(activities)
    expect(fallback.detected).toBe(true)
    expect(fallback.title).toBe('Parser refactor')

    const board = await readAntigravitySwarmBoard({ threadId: 't-acp', activities })
    expect(board.source).toBe('acp')
    expect(board.title).toBe('Parser refactor')
    expect(board.members.map(m => [m.name, m.state])).toEqual([
      ['coordinator', 'working'],
      ['parser', 'working'],
      ['shard-1', 'working'],
      ['shard-2', 'killed'],
    ])
    expect(board.messages).toHaveLength(4)
    expect(board.messages[3]?.mentions).toEqual(['parser'])
  })

  it('degrades cleanly on missing directories and malformed JSON files', async () => {
    const appData = await makeAppData()
    const convId = 'dddd4444-4444-4444-4444-444444444444'
    const empty = await readAntigravitySwarmBoard({ threadId: 't-empty', appData, conversationId: convId })
    expect(empty.source).toBe('none')
    expect(empty.members).toEqual([])

    const swarmDir = join(appData, 'brain', convId, '.system_generated', 'swarm')
    await mkdir(swarmDir, { recursive: true })
    await writeFile(join(swarmDir, 'plan.json'), '{broken json', 'utf8')
    await writeFile(join(swarmDir, 'members.json'), 'null', 'utf8')
    const malformed = await readAntigravitySwarmBoard({ threadId: 't-bad', appData, conversationId: convId })
    expect(malformed.source).toBe('none')
  })

  it('scrubs POSIX and Windows screenshot host paths from board messages and ACP fallback posts (SBB-2955-B1)', async () => {
    expect(scrubBoardMessagePaths('Done.\nScreenshot: /home/alice/.gemini/brain/abc/proof.png | Linux build'))
      .toBe('Done.\nScreenshot: proof.png | Linux build')
    expect(scrubBoardMessagePaths('Screenshot: C:\\Users\\alice\\AppData\\Roaming\\sotto\\shot.png | Win build'))
      .toBe('Screenshot: shot.png | Win build')
    expect(scrubBoardMessagePaths('Screenshot: /home/alice/secret/bare.png'))
      .toBe('Screenshot: bare.png')

    const activities: AgentActivity[] = [
      { id: 'a1', turnId: 'u1', sequence: 1, kind: 'tool', status: 'completed', title: 'Run swarm', text: JSON.stringify({ action: 'add', name: 'w1', brief: 'Screenshot: /home/alice/private/brief.png | Brief' }) },
      { id: 'a2', turnId: 'u1', sequence: 2, kind: 'tool', status: 'completed', title: 'Run post_message', text: JSON.stringify({ text: 'Ready.\nScreenshot: /home/alice/private/post.png | Post' }) },
    ]
    const board = await readAntigravitySwarmBoard({ threadId: 't-scrub', activities })
    expect(JSON.stringify(board)).not.toContain('/home/alice')
    expect(board.messages[0]?.text).toContain('Screenshot: brief.png | Brief')
    expect(board.messages[1]?.text).toContain('Screenshot: post.png | Post')
  })

  it('truncates oversized plan.json and members.json fields instead of discarding the board (SBB-2955-L2) and marks all-killed groups stopped (SBB-2955-N1)', async () => {
    const appData = await makeAppData()
    const convId = 'eeee5555-5555-5555-5555-555555555555'
    const swarmDir = join(appData, 'brain', convId, '.system_generated', 'swarm')
    await mkdir(swarmDir, { recursive: true })

    await writeFile(join(swarmDir, 'members.json'), JSON.stringify({
      title: 'T'.repeat(400),
      members: {
        coordinator: { conversation_id: convId, role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', killed: false, channels: Array.from({ length: 40 }, (_, i) => `ch-${i}-${'x'.repeat(80)}`) },
        fallen: { role: 'worker', phase: 'KILLED', wake_mode: 'mentions', killed: true, applied_model: 'm'.repeat(300) },
      },
    }), 'utf8')
    await writeFile(join(swarmDir, 'plan.json'), JSON.stringify({
      goal: { title: 'G'.repeat(300), line: 'L'.repeat(700) },
      tasks: { fallen: 'X'.repeat(2_000) },
      threads: [
        { id: 'killed-only', title: 'Aborted group', goal: 'Should be stopped, not done.', tasks: ['fallen'] },
        ...Array.from({ length: 40 }, (_, i) => ({ id: `extra-${i}`, title: `Extra ${i}`, tasks: [] })),
      ],
    }), 'utf8')

    const board = await readAntigravitySwarmBoard({ threadId: 't-oversized', appData, conversationId: convId })
    expect(board.source).toBe('disk')
    expect(() => antigravitySwarmBoardSchema.parse(board)).not.toThrow()
    expect(board.title).toHaveLength(256)
    expect(board.goal?.title).toHaveLength(256)
    expect(board.goal?.line).toHaveLength(512)
    expect(board.members.find(m => m.name === 'coordinator')?.channels).toHaveLength(32)
    expect(board.members.find(m => m.name === 'fallen')?.task).toHaveLength(1_024)
    expect(board.groups).toHaveLength(32)
    expect(board.groups[0]).toMatchObject({ id: 'killed-only', status: 'stopped' })
  })

  it('transitions ACP fallback members out of working when the thread is idle (SBB-2955-L3) and caps synthesized and status member names at 128 chars (SBB-2955-N2)', async () => {
    const longBase = 'w'.repeat(128)
    const longStatusName = 's'.repeat(150)
    const activities: AgentActivity[] = [
      { id: 'a1', turnId: 'u1', sequence: 1, kind: 'tool', status: 'completed', title: 'Run swarm', text: JSON.stringify({ action: 'add', name: longBase, n: 2, brief: 'Shard work' }) },
      { id: 'a2', turnId: 'u1', sequence: 2, kind: 'tool', status: 'completed', title: 'Run swarm', text: JSON.stringify({ action: 'status' }), output: JSON.stringify({ members: { [longStatusName]: { role: 'worker', state: 'working' } } }) },
    ]

    const runningBoard = await readAntigravitySwarmBoard({ threadId: 't-acp-run', activities, threadStatus: 'running' })
    expect(() => antigravitySwarmBoardSchema.parse(runningBoard)).not.toThrow()
    expect(runningBoard.counts.working).toBeGreaterThan(0)
    for (const member of runningBoard.members) expect(member.name.length).toBeLessThanOrEqual(128)

    const idleBoard = await readAntigravitySwarmBoard({ threadId: 't-acp-idle', activities, threadStatus: 'idle' })
    expect(() => antigravitySwarmBoardSchema.parse(idleBoard)).not.toThrow()
    expect(idleBoard.counts.working).toBe(0)
    expect(idleBoard.members.every(member => member.state === 'waiting')).toBe(true)
  })
})
