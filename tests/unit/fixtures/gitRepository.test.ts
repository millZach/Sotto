// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { assertWholeBareRepositoryCopy, assertWholeRepositoryCopy, gitRepositorySeed, ownedGitRepository, rewriteOriginUrl } from '../../fixtures/gitRepository'

const owned: Array<{ dispose: () => Promise<void> }> = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const owner of owned.splice(0).reverse()) await owner.dispose()
})

// Deliberately use ordinary Git, as the service does, without fixture command-line overrides.
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

describe('independent Git repository fixtures', () => {
  it('copies valid independent baselines without leaving automatic maintenance behind', async () => {
    const traceRoot = await mkdtemp(join(tmpdir(), 'sotto-git-fixture-trace-'))
    owned.push({ dispose: () => rm(traceRoot, { recursive: true, force: true }) })
    const trace = join(traceRoot, 'git.jsonl')
    vi.stubEnv('GIT_TRACE2_EVENT', trace)

    const seed = await gitRepositorySeed({ files: { 'tracked.txt': 'baseline\n' } })
    owned.push(seed)
    const first = await seed.copy({ secondClone: true })
    owned.push(first)
    const baseline = git(first.repo, 'rev-parse', 'HEAD')
    await writeFile(join(first.repo, 'tracked.txt'), 'first copy\n')
    git(first.repo, 'add', '-A')
    git(first.repo, 'commit', '-qm', 'Change the first copy')
    git(first.repo, 'push', '-q')
    git(first.other, 'pull', '-q', '--ff-only')
    await writeFile(join(first.other, 'other.txt'), 'second clone\n')
    git(first.other, 'add', '-A')
    git(first.other, 'commit', '-qm', 'Change the second clone')
    git(first.other, 'push', '-q')
    git(first.repo, 'fetch', '-q')

    const second = await seed.copy()
    owned.push(second)
    expect(git(second.repo, 'rev-parse', 'HEAD')).toBe(baseline)
    expect(await readFile(join(second.repo, 'tracked.txt'), 'utf8')).toBe('baseline\n')
    expect(git(first.repo, 'rev-parse', 'HEAD')).not.toBe(baseline)
    expect(git(first.other, 'show', 'HEAD:other.txt')).toBe('second clone')
    for (const repo of [first.repo, first.other, first.remote, second.repo]) git(repo, 'fsck', '--no-reflogs')

    const events = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { event: string; argv?: string[] })
    const children = events.filter(event => event.event === 'child_start').map(event => event.argv ?? [])
    // Prove tracing observed real subprocesses, then check that no command detached metadata work.
    expect(children.some(args => args.some(arg => arg.includes('receive-pack')))).toBe(true)
    expect(children.filter(args => args.includes('maintenance') || args.includes('gc'))).toEqual([])
  })

  it('does not run automatic GC even when the pack-count threshold is exceeded', async () => {
    const seed = await gitRepositorySeed()
    owned.push(seed)
    const copy = await seed.copy()
    owned.push(copy)
    git(copy.repo, 'repack')
    await writeFile(join(copy.repo, 'another.txt'), 'another object\n')
    git(copy.repo, 'add', '-A')
    git(copy.repo, 'commit', '-qm', 'Add another object')
    git(copy.repo, 'repack')
    const packDirectory = join(copy.repo, '.git', 'objects', 'pack')
    const before = (await readdir(packDirectory)).filter(name => name.endsWith('.pack')).sort()
    expect(before).toHaveLength(2)
    git(copy.repo, 'config', 'gc.autoPackLimit', '1')
    // Foreground execution makes an unwanted automatic collection fail deterministically, without a sleep.
    git(copy.repo, 'gc', '--auto', '--no-detach')
    expect((await readdir(packDirectory)).filter(name => name.endsWith('.pack')).sort()).toEqual(before)
    expect(git(copy.repo, 'show', 'HEAD:another.txt')).toBe('another object')
    git(copy.repo, 'fsck', '--no-reflogs')
  })

  it('refuses a copy Git would not see as the seed: another HEAD, an unreadable HEAD, or no index', async () => {
    const seed = await gitRepositorySeed()
    owned.push(seed)
    const copy = await seed.copy()
    owned.push(copy)
    const tree = git(copy.repo, 'rev-parse', 'HEAD^{tree}')
    const blob = git(copy.repo, 'rev-parse', 'HEAD:tracked.txt')
    const expected = { commit: seed.commit, objects: seed.objects, symbolicRefs: [['HEAD', seed.headRef]] as const, indexSha256: seed.indexSha256, configSha256: seed.configSha256, files: seed.files }
    await expect(assertWholeRepositoryCopy(copy.repo, tree, expected)).resolves.toBeUndefined()
    await expect(assertWholeRepositoryCopy(copy.repo, tree, { ...expected, commit: '0'.repeat(40) })).rejects.toThrow("its HEAD commit is not the seed's")
    const trackedPath = join(copy.repo, 'tracked.txt')
    const savedTracked = await readFile(trackedPath)
    await unlink(trackedPath)
    await expect(assertWholeRepositoryCopy(copy.repo, tree, expected)).rejects.toThrow('tracked file tracked.txt is missing')
    await writeFile(trackedPath, savedTracked)
    const configPath = join(copy.repo, '.git', 'config')
    const savedConfig = await readFile(configPath)
    await unlink(configPath)
    await expect(assertWholeRepositoryCopy(copy.repo, tree, expected)).rejects.toThrow('.git/config is missing')
    await writeFile(configPath, savedConfig)
    git(copy.repo, 'update-ref', '--no-deref', 'HEAD', seed.commit)
    await expect(assertWholeRepositoryCopy(copy.repo, tree, expected)).rejects.toThrow('its HEAD points to detached instead of refs/heads/main')
    git(copy.repo, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    const blobPath = join(copy.repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2))
    const savedBlob = await readFile(blobPath)
    await unlink(blobPath)
    await expect(assertWholeRepositoryCopy(copy.repo, tree, expected)).rejects.toThrow('Git cannot read its HEAD, refs, or reachable objects')
    await writeFile(blobPath, savedBlob)
    await expect(assertWholeRepositoryCopy(copy.repo, '0'.repeat(40))).rejects.toThrow(`The repository copy at ${copy.repo} is incomplete: its HEAD is not the seed's.`)
    await writeFile(join(copy.repo, '.git', 'HEAD'), '')
    await expect(assertWholeRepositoryCopy(copy.repo, tree)).rejects.toThrow('is incomplete: Git cannot read its HEAD. Nothing ran in it; free some disk space, then run the test again.')
    await writeFile(join(copy.repo, '.git', 'index'), '')
    await expect(assertWholeRepositoryCopy(copy.repo, tree)).rejects.toThrow('is incomplete: .git/index is truncated or corrupted.')
    await unlink(join(copy.repo, '.git', 'index'))
    await expect(assertWholeRepositoryCopy(copy.repo, tree)).rejects.toThrow('is incomplete: .git/index is missing.')
  })

  it('isolates cached remote and second-clone copies from one another and from the seed', async () => {
    const seed = await gitRepositorySeed({ files: { 'tracked.txt': 'baseline\n' }, hooksPath: '.githooks' })
    owned.push(seed)
    const settled = await Promise.allSettled([seed.copy({ secondClone: true }), seed.copy({ secondClone: true })])
    for (const result of settled) if (result.status === 'fulfilled') owned.push(result.value)
    const rejected = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (rejected) throw rejected.reason
    const [first, second] = settled.map(result => (result as PromiseFulfilledResult<Awaited<ReturnType<typeof seed.copy>>>).value) as [
      Awaited<ReturnType<typeof seed.copy>>,
      Awaited<ReturnType<typeof seed.copy>>,
    ]
    const baseline = git(first.repo, 'rev-parse', 'HEAD')
    expect(git(first.repo, 'config', '--local', '--get', 'core.hooksPath')).toBe('.githooks')
    expect(git(first.other, 'config', '--local', '--get', 'core.hooksPath')).toBe('.githooks')
    expect(git(first.repo, 'remote', 'get-url', 'origin')).toBe(first.remote)
    expect(git(first.other, 'remote', 'get-url', 'origin')).toBe(first.remote)
    expect(git(second.repo, 'remote', 'get-url', 'origin')).toBe(second.remote)
    expect(git(second.other, 'remote', 'get-url', 'origin')).toBe(second.remote)

    await writeFile(join(first.repo, 'tracked.txt'), 'changed in first\n')
    git(first.repo, 'add', '-A')
    git(first.repo, 'commit', '-qm', 'Advance first copy')
    git(first.repo, 'push', '-q')
    git(first.other, 'pull', '-q', '--ff-only')

    // Pushing from the first copy moves only its own remote and clone; sibling and later copies keep the baseline.
    expect(git(first.other, 'show', 'HEAD:tracked.txt')).toBe('changed in first')
    expect(git(second.repo, 'rev-parse', 'HEAD')).toBe(baseline)
    expect(git(second.remote, 'rev-parse', 'refs/heads/main')).toBe(baseline)
    expect(git(second.other, 'rev-parse', 'HEAD')).toBe(baseline)

    const third = await seed.copy({ remote: true })
    owned.push(third)
    expect(git(third.remote, 'rev-parse', 'refs/heads/main')).toBe(baseline)
    expect(git(third.repo, 'remote', 'get-url', 'origin')).toBe(third.remote)
    const plain = await seed.copy()
    owned.push(plain)
    expect(git(plain.repo, 'remote')).toBe('')
    for (const repo of [first.repo, first.other, first.remote, second.repo, second.other, second.remote, third.repo, third.remote, plain.repo]) {
      git(repo, 'fsck', '--no-reflogs')
    }
  })

  it('round-trips paths with backslashes and spaces through rewriteOriginUrl and verifies copied bare remotes', async () => {
    const seed = await gitRepositorySeed({ files: { 'tracked.txt': 'baseline\n' } })
    owned.push(seed)
    const copy = await seed.copy({ remote: true })
    owned.push(copy)
    const commit = git(copy.repo, 'rev-parse', 'HEAD')
    const tree = git(copy.repo, 'rev-parse', 'HEAD^{tree}')
    const blob = git(copy.repo, 'rev-parse', 'HEAD:tracked.txt')
    const upstreamRefs: ReadonlyArray<readonly [string, string]> = [['refs/remotes/origin/main', commit], ['refs/remotes/origin/HEAD', commit]]
    const upstreamSymbolic: ReadonlyArray<readonly [string, string]> = [['HEAD', seed.headRef], ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main']]
    const remoteExpected = { commit, objects: seed.objects, refs: upstreamRefs, symbolicRefs: upstreamSymbolic, indexSha256: seed.indexSha256, files: seed.files }
    await expect(assertWholeRepositoryCopy(copy.repo, tree, remoteExpected)).resolves.toBeUndefined()
    await expect(rewriteOriginUrl(copy.repo, copy.remote, undefined, '0'.repeat(64))).rejects.toThrow('.git/config is truncated or corrupted')
    const rewrittenDigest = await rewriteOriginUrl(copy.repo, copy.remote)
    await expect(assertWholeRepositoryCopy(copy.repo, tree, { ...remoteExpected, configSha256: rewrittenDigest })).resolves.toBeUndefined()
    const repoConfigPath = join(copy.repo, '.git', 'config')
    const savedRepoConfig = await readFile(repoConfigPath)
    await writeFile(repoConfigPath, Buffer.concat([savedRepoConfig, Buffer.from('\n# altered\n')]))
    await expect(assertWholeRepositoryCopy(copy.repo, tree, { ...remoteExpected, configSha256: rewrittenDigest })).rejects.toThrow('.git/config is truncated or corrupted')
    await writeFile(repoConfigPath, savedRepoConfig)
    git(copy.repo, 'update-ref', '--no-deref', 'refs/remotes/origin/HEAD', commit)
    await expect(assertWholeRepositoryCopy(copy.repo, tree, remoteExpected)).rejects.toThrow('its refs/remotes/origin/HEAD points to detached instead of refs/remotes/origin/main')
    git(copy.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    git(copy.repo, 'update-ref', '-d', 'refs/remotes/origin/main')
    await expect(assertWholeRepositoryCopy(copy.repo, tree, remoteExpected)).rejects.toThrow('Git cannot read its HEAD, refs, or reachable objects')
    git(copy.repo, 'update-ref', 'refs/remotes/origin/main', commit)
    await expect(assertWholeBareRepositoryCopy(copy.remote, 'main', commit, tree, seed.objects)).resolves.toBeUndefined()
    await expect(assertWholeBareRepositoryCopy(join(copy.repo, '.git'), 'main', commit, tree, seed.objects)).rejects.toThrow('it is not a bare repository')
    await expect(assertWholeBareRepositoryCopy(copy.remote, 'main', '0'.repeat(40), tree, seed.objects)).rejects.toThrow(`The bare repository copy at ${copy.remote} is incomplete: its HEAD is not the seed's.`)
    const blobPath = join(copy.remote, 'objects', blob.slice(0, 2), blob.slice(2))
    const savedBlob = await readFile(blobPath)
    await unlink(blobPath)
    await expect(assertWholeBareRepositoryCopy(copy.remote, 'main', commit, tree, seed.objects)).rejects.toThrow('Git cannot read its HEAD or reachable objects')
    await writeFile(blobPath, savedBlob)
    git(copy.remote, 'symbolic-ref', 'HEAD', 'refs/heads/missing')
    const brokenHead = await assertWholeBareRepositoryCopy(copy.remote, 'main', commit, tree, seed.objects).then(() => undefined, (error: unknown) => error as Error & { cause?: Error })
    expect(brokenHead?.message).toContain('Git cannot read its HEAD')
    expect(brokenHead?.cause?.message).toContain('Fixture command `git rev-parse')
    await unlink(join(copy.remote, 'HEAD'))
    await expect(assertWholeBareRepositoryCopy(copy.remote, 'main', commit, tree, seed.objects)).rejects.toThrow('is incomplete: HEAD is missing.')

    const windowsStyle = 'C:\\Users\\runner admin\\AppData\\Local\\Temp\\sotto-git-fixture-123\\remote.git'
    await rewriteOriginUrl(copy.repo, windowsStyle, copy.remote)
    expect(git(copy.repo, 'config', '--local', '--get', 'remote.origin.url')).toBe(windowsStyle)
  })

  it('accepts a cached second clone whose checkout normalizes line endings via .gitattributes', async () => {
    const seed = await gitRepositorySeed({ files: { '.gitattributes': 'tracked.txt text eol=crlf\n', 'tracked.txt': 'line one\nline two\n' } })
    owned.push(seed)
    const copy = await seed.copy({ secondClone: true })
    owned.push(copy)
    expect(await readFile(join(copy.other, 'tracked.txt'), 'utf8')).toBe('line one\r\nline two\r\n')
  })

  it('refuses copyInto when targeting an existing folder or a path outside the temporary directory', async () => {
    const seed = await gitRepositorySeed({ files: { 'tracked.txt': 'baseline\n' } })
    owned.push(seed)
    const sandbox = await mkdtemp(join(tmpdir(), 'sotto-git-fixture-guard-'))
    owned.push({ dispose: () => rm(sandbox, { recursive: true, force: true }) })
    const innerTemp = join(sandbox, 'inner-temp')
    const dotDotPrefixed = join(innerTemp, '..cache')
    const existing = join(innerTemp, 'existing')
    await mkdir(dotDotPrefixed, { recursive: true })
    await mkdir(existing, { recursive: true })
    vi.stubEnv('TMPDIR', innerTemp)
    vi.stubEnv('TEMP', innerTemp)
    vi.stubEnv('TMP', innerTemp)
    await expect(seed.copyInto(existing)).rejects.toThrow('Refusing to overwrite existing destination')
    await expect(seed.copyInto(join(sandbox, 'outside'))).rejects.toThrow('outside the temporary directory')
    await expect(seed.copyInto(join(dotDotPrefixed, 'repo'))).resolves.toBeUndefined()
  })

  // #1002: fixture commands on the Windows runner exited 1 with nothing on stderr, so the cause was never recorded.
  it('names how a failed fixture command ended, with Git\'s trace, its locks and the repository\'s status', async () => {
    const made = await ownedGitRepository()
    owned.push(made)
    await writeFile(join(made.repo, 'tracked.txt'), 'changed\n')
    await writeFile(join(made.repo, '.git', 'index.lock'), '')
    // `diff --quiet` exits 1 with nothing on stdout or stderr: the same outward shape as the runner's failures.
    const quiet = (() => { try { made.git('diff', '--quiet'); return undefined } catch (error) { return error as Error & { status?: number } } })()
    expect(quiet?.status).toBe(1)
    expect(quiet?.message).toContain(`Fixture command \`git diff --quiet\` in ${made.repo} exited 1. Git reported its own exit.`)
    // Git for Windows names itself `git.exe` in the start line's argv.
    expect(quiet?.message).toMatch(/stderr and trace:\n[\s\S]*\| d0 \|[^\n]*\| start +\|[^\n]*\bgit(?:\.exe)? diff --quiet\r?\n[\s\S]*\| d0 \|[^\n]*\| exit +\|[^\n]*code:1\r?\n/u)
    expect(quiet?.message).toMatch(/GIT_\* variables: .*GIT_CONFIG_NOSYSTEM/u)
    expect(quiet?.message).toContain(`lock files: ${join('.git', 'index.lock')}`)
    expect(quiet?.message).toMatch(/git status: \n# branch\.oid [0-9a-f]{40}\n# branch\.head main\n1 \.M .* tracked\.txt/u)
  })

  it.skipIf(process.platform === 'win32')('says when Git was ended from outside before it could report its exit, even after a child Git reported its own', async () => {
    const made = await ownedGitRepository()
    owned.push(made)
    // A shell alias that kills the Git running it stands in for a process ended from outside, as taskkill /F would.
    // The child Git it runs first writes its own exit to the same trace, one level deeper.
    const killed = (() => { try { made.git('-c', 'alias.vanish=!git --version; kill -9 $PPID', 'vanish'); return undefined } catch (error) { return error as Error } })()
    expect(killed?.message).toMatch(/\| d1 \|[^\n]*\| exit +\|/u)
    expect(killed?.message).toMatch(/was ended by SIGKILL\. Git never reported its own exit, so something outside it ended it\./u)
  })

  it('keeps Git\'s trace on when the inherited environment turns it off', async () => {
    const made = await ownedGitRepository()
    owned.push(made)
    await writeFile(join(made.repo, 'tracked.txt'), 'changed\n')
    vi.stubEnv('GIT_TRACE2', '0')
    vi.stubEnv('GIT_TRACE2_PERF', '0')
    const quiet = (() => { try { made.git('diff', '--quiet'); return undefined } catch (error) { return error as Error & { status?: number } } })()
    expect(quiet?.status).toBe(1)
    expect(quiet?.message).toContain('exited 1. Git reported its own exit.')
    expect(quiet?.message).toMatch(/GIT_\* variables: .*GIT_TRACE2_PERF/u)
  })

  it('names the launch error when Git could not start', async () => {
    const made = await ownedGitRepository()
    owned.push(made)
    vi.stubEnv('PATH', join(made.root, 'no-git-here'))
    vi.stubEnv('Path', join(made.root, 'no-git-here'))
    const missing = (() => { try { made.git('status'); return undefined } catch (error) { return error as Error & { code?: string } } })()
    expect(missing?.code).toBe('ENOENT')
    expect(missing?.message).toContain(`Fixture command \`git status\` in ${made.repo} could not start (ENOENT). Git never ran.`)
  })
})
