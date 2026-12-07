// @vitest-environment node
/**
 * The Phase 1 desktop engine boundary (ADR-0210): nothing under `src/main/engine/` may import Electron,
 * the cached `FilesBindingsMirror` / `FilesBindingsTracker` emits only real folder/title changes,
 * `EngineIpcRegistry` routes authenticated role calls without Electron, and the pure-Node picture helpers
 * handle thumbnails and metadata-free photo redraws.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { write as writePng } from 'pngjs/lib/png-sync'
import { FilesBindingsMirror, FilesBindingsTracker } from '../../../../src/main/engine/filesBindingsMirror'
import { EngineIpcRegistry } from '../../../../src/main/engine/ipcRegistry'
import { isAuthorizedIpcSender } from '../../../../src/main/ipc/registerIpc'
import { pictureRedraw, pictureThumbnail } from '../../../../src/host/pictureCopy'
import { PictureMaker } from '../../../../src/host/pictureMaker'
import { AgentCredentials } from '../../../../src/main/agents/credentials'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { AgentHostSnapshot, AgentProject, AgentThread } from '../../../../src/shared/agents'

function walkTsFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) results.push(...walkTsFiles(full))
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) results.push(full)
  }
  return results
}

function makePngDataUrl(width: number, height: number): string {
  const data = Buffer.alloc(width * height * 4)
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 40
    data[i + 1] = 120
    data[i + 2] = 200
    data[i + 3] = 255
  }
  const encoded = writePng({ width, height, data }, { colorType: 6, inputColorType: 6, inputHasAlpha: true })
  return `data:image/png;base64,${encoded.toString('base64')}`
}

function makeThread(overrides: Partial<AgentThread> & { id: string; projectId: string; title: string }): AgentThread {
  return {
    providerId: 'codex',
    status: 'idle',
    updatedAt: '2026-11-20T00:00:00.000Z',
    createdAt: '2026-11-20T00:00:00.000Z',
    messages: [],
    activities: [],
    pendingRequests: [],
    ...overrides,
  } as unknown as AgentThread
}

function staticValueImportSpecifiers(filePath: string, source: string): string[] {
  const parsed = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true)
  const specifiers: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause
      if (!clause) {
        // Side-effect import (`import './mod'`) always evaluates the target at load time.
        specifiers.push(node.moduleSpecifier.text)
      } else if (!clause.isTypeOnly) {
        const hasValueBinding = Boolean(clause.name)
          || !clause.namedBindings
          || ts.isNamespaceImport(clause.namedBindings)
          || clause.namedBindings.elements.some(element => !element.isTypeOnly)
        if (hasValueBinding) specifiers.push(node.moduleSpecifier.text)
      }
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const hasValueBinding = !node.exportClause
        || ts.isNamespaceExport(node.exportClause)
        || node.exportClause.elements.some(element => !element.isTypeOnly)
      if (hasValueBinding) specifiers.push(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
      const arg = node.arguments[0]
      if (arg && ts.isStringLiteral(arg)) specifiers.push(arg.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return specifiers
}

function isOutOfProcessEngineFlag(expr: ts.Expression): boolean {
  const unwrapped = ts.isParenthesizedExpression(expr) ? expr.expression : expr
  if (ts.isElementAccessExpression(unwrapped)) {
    return ts.isIdentifier(unwrapped.expression)
      && unwrapped.expression.text === 'owlFeatures'
      && ts.isStringLiteral(unwrapped.argumentExpression)
      && unwrapped.argumentExpression.text === 'out-of-process-engine'
  }
  return false
}

function isInsideInProcessEngineBranch(node: ts.Node): boolean {
  let current: ts.Node | undefined = node
  while (current?.parent) {
    const parent: ts.Node = current.parent
    if (ts.isConditionalExpression(parent) && parent.whenFalse === current && isOutOfProcessEngineFlag(parent.condition)) {
      return true
    }
    if (ts.isIfStatement(parent)) {
      if (parent.elseStatement === current && isOutOfProcessEngineFlag(parent.expression)) return true
      if (
        parent.thenStatement === current
        && ts.isPrefixUnaryExpression(parent.expression)
        && parent.expression.operator === ts.SyntaxKind.ExclamationToken
        && isOutOfProcessEngineFlag(parent.expression.operand)
      ) {
        return true
      }
    }
    current = parent
  }
  return false
}

function resolveLocalTsFile(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null
  const base = resolve(dirname(fromFile), specifier)
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}.mts`, join(base, 'index.ts')]) {
    if (existsSync(candidate) && /\.(?:ts|tsx|mts)$/u.test(candidate)) return candidate
  }
  return null
}

function collectStaticImportGraph(entryFile: string): Set<string> {
  const visited = new Set<string>()
  const queue = [resolve(entryFile)]
  while (queue.length > 0) {
    const current = queue.shift()!
    if (visited.has(current)) continue
    visited.add(current)
    const source = readFileSync(current, 'utf8')
    for (const specifier of staticValueImportSpecifiers(current, source)) {
      const target = resolveLocalTsFile(current, specifier)
      if (target !== null && !visited.has(target)) queue.push(target)
    }
  }
  return visited
}

describe('desktop engine zero-Electron boundary (ADR-0210)', () => {
  it('forbids any import or require of electron under src/main/engine/', () => {
    const engineRoot = join(process.cwd(), 'src/main/engine')
    const offenders: string[] = []
    const pattern = /\bfrom\s+['"]electron['"]|\brequire\s*\(\s*['"]electron['"]\s*\)|\bimport\s*\(\s*['"]electron['"]\s*\)/u
    for (const file of walkTsFiles(engineRoot)) {
      const source = readFileSync(file, 'utf8')
      if (pattern.test(source)) offenders.push(relative(process.cwd(), file))
    }
    expect(offenders).toEqual([])
  })

  it('keeps src/main/index.ts free of static imports into the desktop engine graph and confines dynamic loading to the in-process branch (ADR-0210)', () => {
    const entryPath = join(process.cwd(), 'src/main/index.ts')
    const entrySource = readFileSync(entryPath, 'utf8')
    const parsedEntry = ts.createSourceFile(entryPath, entrySource, ts.ScriptTarget.Latest, true)

    const dynamicEngineImports: ts.CallExpression[] = []
    const findDynamicImports = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node)
        && node.expression.kind === ts.SyntaxKind.ImportKeyword
        && node.arguments[0]
        && ts.isStringLiteral(node.arguments[0])
        && node.arguments[0].text === './engine/createDesktopEngine'
      ) {
        dynamicEngineImports.push(node)
      }
      ts.forEachChild(node, findDynamicImports)
    }
    findDynamicImports(parsedEntry)
    expect(dynamicEngineImports).toHaveLength(1)
    expect(isInsideInProcessEngineBranch(dynamicEngineImports[0]!)).toBe(true)

    const reachable = [...collectStaticImportGraph(entryPath)].map(file => relative(process.cwd(), file).replaceAll('\\', '/'))
    const forbidden = [
      'src/main/engine/createDesktopEngine.ts',
      'src/main/agents/control.ts',
      'src/main/agents/watcher.ts',
      'src/main/agents/ipcCore.ts',
      'src/main/hosts/desktopHostRouter.ts',
      'src/main/hosts/desktopHosts.ts',
      'src/main/phones/phoneAccess.ts',
      'src/host/socketServer.ts',
    ]
    expect(reachable.filter(file => forbidden.includes(file) || file.startsWith('src/main/agents/providers/'))).toEqual([])
  })
})

describe('FilesBindingsTracker and FilesBindingsMirror', () => {
  it('tracks incremental local binding, project folder, title and deletion deltas', () => {
    const tracker = new FilesBindingsTracker()
    const mirror = new FilesBindingsMirror()
    const projectA: AgentProject = { id: 'p1', title: 'Repo', path: '/repo' }
    const thread1 = makeThread({ id: 't1', projectId: 'p1', title: 'First title', workingDirectory: '/repo/wt1' })
    const host1 = { projects: [projectA], threads: [thread1] } as unknown as AgentHostSnapshot

    const initial = tracker.syncLocal(host1)
    expect(initial).not.toBeNull()
    mirror.apply(initial!)
    expect(mirror.projectFolder('p1')).toBe('/repo')
    expect(mirror.threadTitle('t1')).toBe('First title')
    expect(mirror.resolveBinding('t1')).toMatchObject({ threadId: 't1', projectId: 'p1', workingDirectory: '/repo/wt1' })

    // Unchanged array references emit zero delta.
    expect(tracker.syncLocal(host1)).toBeNull()

    // Same thread object reference in a new array emits zero delta.
    const hostSameRef = { projects: host1.projects, threads: [thread1] } as unknown as AgentHostSnapshot
    expect(tracker.syncLocal(hostSameRef)).toBeNull()

    // Title-only change emits only threadTitles, not bindings or projectFolders.
    const thread1Renamed = { ...thread1, title: 'Renamed' }
    const renameDelta = tracker.syncLocal({ projects: host1.projects, threads: [thread1Renamed] } as unknown as AgentHostSnapshot)
    expect(renameDelta).toEqual({ threadTitles: { t1: 'Renamed' } })
    mirror.apply(renameDelta!)
    expect(mirror.threadTitle('t1')).toBe('Renamed')

    // Removing the thread clears its cached binding and title.
    const removeDelta = tracker.syncLocal({ projects: host1.projects, threads: [] } as unknown as AgentHostSnapshot)
    expect(removeDelta).toEqual({ bindings: { t1: null }, threadTitles: { t1: null } })
    mirror.apply(removeDelta!)
    expect(mirror.resolveBinding('t1')).toBeNull()
    expect(mirror.threadTitle('t1')).toBe('t1')

    // A thread whose worktree is still creating (status !== 'ready') must not throw; it resolves to null until ready.
    const pendingWorktree = makeThread({ id: 't2', projectId: 'p1', title: 'Pending WT', worktree: { status: 'creating', branch: 'sotto/test' } as unknown as AgentThread['worktree'] })
    const pendingDelta = tracker.syncLocal({ projects: host1.projects, threads: [pendingWorktree] } as unknown as AgentHostSnapshot)
    expect(pendingDelta).toEqual({ threadTitles: { t2: 'Pending WT' } })
    mirror.apply(pendingDelta!)
    expect(mirror.resolveBinding('t2')).toBeNull()
  })

  it('tells the shell the moment a thread closes or goes, so what waits on it can end (ADR-0222, November 27 amendment)', () => {
    const tracker = new FilesBindingsTracker()
    const mirror = new FilesBindingsMirror()
    const projects: AgentProject[] = [{ id: 'p1', title: 'Repo', path: '/repo' }]
    const open = makeThread({ id: 't1', projectId: 'p1', title: 'Open', workingDirectory: '/repo/wt1' })
    const other = makeThread({ id: 't2', projectId: 'p1', title: 'Other', workingDirectory: '/repo/wt2' })
    expect(mirror.apply(tracker.syncLocal({ projects, threads: [open, other] } as unknown as AgentHostSnapshot)!)).toEqual([])
    // Archiving closes the thread; its folder and title stay, so only the closed flag moves.
    const archived = { ...open, archivedAt: '2026-11-27T00:00:00.000Z' }
    const closing = tracker.syncLocal({ projects, threads: [archived, other] } as unknown as AgentHostSnapshot)
    expect(closing).toEqual({ closedThreads: { t1: true } })
    expect(mirror.apply(closing!)).toEqual(['t1'])
    // Another thread's change, or the whole list again after a restart, does not end a thread that was closed already.
    const renamed = { ...other, title: 'Renamed' }
    expect(mirror.apply(tracker.syncLocal({ projects, threads: [archived, renamed] } as unknown as AgentHostSnapshot)!)).toEqual([])
    expect(mirror.apply(tracker.snapshot())).toEqual([])
    const reopened = tracker.syncLocal({ projects, threads: [open, renamed] } as unknown as AgentHostSnapshot)
    expect(reopened).toEqual({ closedThreads: { t1: null } })
    expect(mirror.apply(reopened!)).toEqual([])
    const deleted = tracker.syncLocal({ projects, threads: [open] } as unknown as AgentHostSnapshot)
    expect(deleted).toEqual({ bindings: { t2: null }, threadTitles: { t2: null } })
    expect(mirror.apply(deleted!)).toEqual(['t2'])
    // A restart's list that no longer has a thread ends it too.
    expect(mirror.apply({ ...tracker.snapshot(), threadTitles: {}, bindings: {} })).toEqual(['t1'])
  })

  it('leaves a thread or project the user settled open, since Settle keeps its running work and its cards (ADR-0222, November 27 amendment)', () => {
    const tracker = new FilesBindingsTracker()
    const mirror = new FilesBindingsMirror()
    const projects: AgentProject[] = [{ id: 'p1', title: 'Repo', path: '/repo' }]
    const open = makeThread({ id: 't1', projectId: 'p1', title: 'Open', workingDirectory: '/repo/wt1' })
    expect(mirror.apply(tracker.syncLocal({ projects, threads: [open] } as unknown as AgentHostSnapshot)!)).toEqual([])
    const at = '2026-11-27T00:00:00.000Z'
    // Settle and Settle project put work aside and can be undone; a download waiting there waits, as a card does.
    for (const snapshot of [{ projects, threads: [{ ...open, workspaceSettledAt: at }] }, { projects: [{ ...projects[0]!, workspaceSettledAt: at }], threads: [open] }]) {
      const delta = tracker.syncLocal(snapshot as unknown as AgentHostSnapshot)
      expect(delta?.closedThreads).toBeUndefined()
      expect(delta ? mirror.apply(delta) : []).toEqual([])
    }
  })

  it('tracks hosted terminal folders and SSH hosts and supports full reset snapshots', () => {
    const tracker = new FilesBindingsTracker()
    const mirror = new FilesBindingsMirror()
    const delta = tracker.syncHosted(
      ['host:h1:t1'],
      id => id === 'host:h1:t1' ? { hostId: 'h1', projectId: 'p1', workingDirectory: '/srv/wt', projectFolder: '/srv/repo' } : undefined,
      [['h1', { target: 'dev@forge', sshPort: 2222 }]],
    )
    expect(delta).not.toBeNull()
    mirror.apply(delta!)
    expect(mirror.hostedThreadFolders('host:h1:t1')).toEqual({ hostId: 'h1', projectId: 'p1', workingDirectory: '/srv/wt', projectFolder: '/srv/repo' })
    expect(mirror.terminalHost('h1')).toEqual({ target: 'dev@forge', sshPort: 2222 })

    // Identical hosted state emits null.
    expect(tracker.syncHosted(
      ['host:h1:t1'],
      () => ({ hostId: 'h1', projectId: 'p1', workingDirectory: '/srv/wt', projectFolder: '/srv/repo' }),
      [['h1', { target: 'dev@forge', sshPort: 2222 }]],
    )).toBeNull()

    const mirror2 = new FilesBindingsMirror()
    mirror2.apply(tracker.snapshot())
    expect(mirror2.terminalHost('h1')).toEqual({ target: 'dev@forge', sshPort: 2222 })
  })
})

describe('EngineIpcRegistry', () => {
  it('authorizes main vs popup roles through registerIpc helpers without Electron', async () => {
    const registry = new EngineIpcRegistry()
    registry.handle('test:main-only', (event, value) => {
      if (!isAuthorizedIpcSender(event, registry.senders(), ['main'])) throw new Error('MAIN_ONLY')
      return `ok:${String(value)}`
    })
    expect(registry.channels()).toEqual(['test:main-only'])
    await expect(registry.invoke('test:main-only', 'main', [42])).resolves.toBe('ok:42')
    await expect(registry.invoke('test:main-only', 'popup', [42])).rejects.toThrow('MAIN_ONLY')
    registry.removeHandler('test:main-only')
    await expect(registry.invoke('test:main-only', 'main', [42])).rejects.toThrow('ENGINE_IPC_CHANNEL_UNAVAILABLE')
  })
})

describe('pure-Node desktop picture helpers (ADR-0210)', () => {
  it('scales large PNGs into JPEG tile thumbnails and leaves small ones untouched', () => {
    const small = makePngDataUrl(64, 48)
    expect(pictureThumbnail(small, 208, 140)).toBe(small)

    const large = makePngDataUrl(800, 600)
    const thumb = pictureThumbnail(large, 208, 140)
    expect(thumb).toMatch(/^data:image\/jpeg;base64,/u)
  })

  it('redraws PNG pixels cleanly without retaining source metadata', () => {
    const png = makePngDataUrl(32, 24)
    const redrawn = pictureRedraw(png, 'image/png')
    expect(redrawn).not.toBeNull()
    expect(redrawn?.kind).toBe('image/png')
    expect(redrawn?.dataUrl).toMatch(/^data:image\/png;base64,/u)
  })

  it('returns null from PictureMaker.thumbnail on unsupported kinds or unavailable worker instead of caching unscaled originals', async () => {
    const maker = new PictureMaker(join(process.cwd(), 'nonexistent-picture-worker.js'))
    try {
      await expect(maker.thumbnail('data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 208, 140)).resolves.toBeNull()
      await expect(maker.thumbnail(makePngDataUrl(800, 600), 208, 140)).resolves.toBeNull()
    } finally {
      await maker.close()
    }
  })
})

describe('AgentCredentials.exportSnapshot unreadable slots (L4)', () => {
  it('records decrypt errors in unreadable instead of silently returning empty strings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sotto-cred-snap-'))
    try {
      let failDecrypt = false
      const credentials = new AgentCredentials(dir, {
        isEncryptionAvailable: () => true,
        encryptString: value => Buffer.from(`enc:${value}`, 'utf8'),
        decryptString: buffer => {
          if (failDecrypt) throw new Error('Keychain decrypt failed')
          return buffer.toString('utf8').replace(/^enc:/u, '')
        },
      })
      await credentials.load()
      await credentials.set('formatting', 'sk-test-key')
      expect(credentials.exportSnapshot().plaintext['formatting']).toBe('sk-test-key')
      expect(credentials.exportSnapshot().unreadable).toEqual({})

      failDecrypt = true
      const snap = credentials.exportSnapshot()
      expect(snap.sealed['formatting']).toBeTruthy()
      expect(snap.plaintext['formatting']).toBeUndefined()
      expect(snap.unreadable['formatting']).toBe('Keychain decrypt failed')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
