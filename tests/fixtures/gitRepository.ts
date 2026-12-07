import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, realpathSync, type Dirent } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export interface GitRepositoryOptions {
  files?: Readonly<Record<string, string | Uint8Array>>
  branch?: string
  message?: string
  identity?: { name: string; email: string }
  hooksPath?: string
  inheritLineEndings?: boolean
  remote?: boolean
  secondClone?: boolean
}

/** Fixture commands ignore machine config; local config also protects Git run by the service under test. */
export function runFixtureGit(cwd: string, ...args: string[]): string {
  // Git's own trace goes to its stderr, which is read only when the command fails: it says whether Git started, how
  // far it got and whether it ended itself. On the Windows runner fixture commands have exited 1 with nothing on
  // stderr (#1002), which the trace tells apart from Git refusing on its own. It is set after the inherited
  // variables so an inherited value cannot turn it off, and the performance format is used because it gives each
  // line the depth of the Git that wrote it, which tells the launched Git's exit apart from a child Git's.
  const env: NodeJS.ProcessEnv = { ...fixtureGitEnvironment(), GIT_TRACE2_PERF: '2' }
  try { return execFileSync('git', args, { cwd, env, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }
  catch (error) { throw describeFixtureGitFailure(error, cwd, args, env) }
}

function fixtureGitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|CONFIG_PARAMETERS)$/u.test(key)) delete env[key]
  }
  return env
}

/**
 * Rewrites a failed fixture command's message so the failure names its cause: how it ended, Git's trace and stderr,
 * which GIT_* variables it saw, any lock files in the repository and what `git status` says there now. The error keeps
 * its own status, signal and output for callers that read them.
 */
function describeFixtureGitFailure(error: unknown, cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): unknown {
  if (!(error instanceof Error)) return error
  const failed = error as Error & { status?: number | null; signal?: NodeJS.Signals | null; stdout?: string; stderr?: string; code?: string }
  const stderr = (failed.stderr ?? '').trim()
  // Node reports a launch failure (ENOENT, E2BIG) with a null status and no signal, keeping the cause in `code`.
  const notStarted = failed.status == null && !failed.signal && typeof failed.code === 'string'
  const ended = notStarted ? `could not start (${failed.code})`
    : failed.signal ? `was ended by ${failed.signal}` : `exited ${failed.status ?? 'without a status'}`
  const trace = notStarted ? 'Git never ran.'
    : !stderr ? 'Git wrote nothing, not even its trace, so it ended before it started or was ended from outside.'
    : launchedGitReportedExit(stderr) ? 'Git reported its own exit.' : 'Git never reported its own exit, so something outside it ended it.'
  const lines = [
    `Fixture command \`git ${args.join(' ')}\` in ${cwd} ${ended}. ${trace}`,
    `stdout: ${(failed.stdout ?? '').trim() || '(empty)'}`,
    `stderr and trace:\n${stderr || '(empty)'}`,
    `GIT_* variables: ${Object.keys(env).filter(key => key.startsWith('GIT_')).sort().join(', ')}`,
    `lock files: ${lockFiles(cwd).join(', ') || 'none'}`,
    `git status: ${fixtureGitStatus(cwd, env)}`,
  ]
  failed.message = lines.join('\n')
  return failed
}

/**
 * The trace's exit line is written by Git as it ends itself; a trace without one was cut off from outside. Child Git
 * processes write to the same trace one level deeper, so only an exit at the depth of the first `start` counts.
 */
function launchedGitReportedExit(trace: string): boolean {
  const depth = /(?:^|\| )d(\d+) \|[^|\n]*\| start +\|/mu.exec(trace)?.[1]
  return depth !== undefined && new RegExp(`(?:^|\\| )d${depth} \\|[^|\\n]*\\| exit +\\|`, 'mu').test(trace)
}

function lockFiles(cwd: string): string[] {
  const found: string[] = []
  const visit = (folder: string, depth: number): void => {
    let entries: Dirent[]
    try { entries = readdirSync(folder, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const path = join(folder, entry.name)
      if (entry.isDirectory() && depth < 3 && entry.name !== 'objects') visit(path, depth + 1)
      else if (entry.name.endsWith('.lock')) found.push(relative(cwd, path))
    }
  }
  for (const git of [join(cwd, '.git'), cwd]) if (existsSync(join(git, 'HEAD'))) { visit(git, 0); break }
  return found
}

function fixtureGitStatus(cwd: string, env: NodeJS.ProcessEnv): string {
  try {
    const status = execFileSync('git', ['status', '--porcelain=v2', '--branch', '--untracked-files=all'], { cwd, env, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    return status ? `\n${status}` : '(clean)'
  } catch (statusError) {
    const failed = statusError as { status?: number | null; signal?: string | null; stderr?: string; message?: string }
    return `could not read it (${failed.signal ?? `exit ${failed.status ?? '?'}`}): ${(failed.stderr ?? failed.message ?? '').trim()}`
  }
}

/** Quotes a path or string for Git's config parser, preserving backslashes and spaces verbatim. */
export function formatGitConfigValue(value: string): string {
  if (/[\r\n]/u.test(value)) throw new Error('Git config value cannot contain newlines')
  return `"${value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')}"`
}

/**
 * Rewrites `[remote "origin"]`'s `url` entry in a copied repository so it points only to its own remote.
 * Fails closed if the entry is missing, duplicated, or if `forbiddenPath` still appears in the config.
 */
export async function rewriteOriginUrl(repo: string, remoteUrl: string, forbiddenPath?: string, expectedConfigSha256?: string): Promise<string> {
  const configPath = join(repo, '.git', 'config')
  const rawBytes = await readFile(configPath)
  if (expectedConfigSha256 !== undefined && sha256(rawBytes) !== expectedConfigSha256) {
    throw new Error(`The repository copy at ${repo} is incomplete: .git/config is truncated or corrupted. Nothing ran in it; free some disk space, then run the test again.`)
  }
  const raw = rawBytes.toString('utf8')
  const lines = raw.split(/\r?\n/u)
  let inOriginRemote = false
  let replaced = 0
  for (let i = 0; i < lines.length; i++) {
    const section = /^\s*\[(.+)\]\s*$/u.exec(lines[i]!)
    if (section) {
      inOriginRemote = /^remote\s+"origin"$/u.test(section[1]!.trim().replace(/^remote\b/iu, 'remote'))
      continue
    }
    if (!inOriginRemote) continue
    const match = /^(\s*)url\s*=.*$/iu.exec(lines[i]!)
    if (!match) continue
    lines[i] = `${match[1]}url = ${formatGitConfigValue(remoteUrl)}`
    replaced++
  }
  if (replaced !== 1) throw new Error(`Expected exactly one [remote "origin"] url entry in ${configPath}, found ${replaced}.`)
  const updated = lines.join('\n')
  if (forbiddenPath) {
    const variants = new Set([forbiddenPath, forbiddenPath.replace(/\\/gu, '/'), forbiddenPath.replace(/\\/gu, '\\\\')])
    for (const variant of variants) {
      if (variant && updated.includes(variant)) throw new Error(`Seed remote path still appears in ${configPath} after rewriting origin.`)
    }
  }
  const updatedBytes = Buffer.from(updated, 'utf8')
  await writeFile(configPath, updatedBytes)
  return sha256(updatedBytes)
}

export async function configureGitRepository(directory: string, options: GitRepositoryOptions, bare = false): Promise<void> {
  const config = join(directory, bare ? 'config' : '.git/config')
  const identity = options.identity ?? { name: 'Fixture', email: 'fixture@example.invalid' }
  const hooksPath = bare ? 'hooks' : (options.hooksPath ?? '.git/hooks')
  const lineEndings = options.inheritLineEndings ? '' : ' autocrlf = false\n eol = lf\n'
  // A finished fixture command must not leave maintenance changing metadata while a seed is copied.
  // Keep this local so Git invoked by the service under test has the same rule as fixture commands.
  await writeFile(config, await readFile(config, 'utf8') + `\n[user]\n name = ${formatGitConfigValue(identity.name)}\n email = ${formatGitConfigValue(identity.email)}\n[commit]\n gpgSign = false\n[tag]\n gpgSign = false\n[core]\n${lineEndings} hooksPath = ${formatGitConfigValue(hooksPath)}\n[maintenance]\n auto = false\n[gc]\n auto = 0\n`)
}

/** Borrowed directory: used by workspaceFixture/sendGit, whose owner already removes the enclosing root. */
export async function initializeGitRepository(directory: string, options: GitRepositoryOptions = {}): Promise<void> {
  await mkdir(directory, { recursive: true })
  runFixtureGit(directory, 'init', '--template=', '-q', '-b', options.branch ?? 'main')
  await configureGitRepository(directory, options)
  for (const [path, contents] of Object.entries(options.files ?? { 'tracked.txt': 'baseline' })) {
    const target = resolve(directory, path)
    if (isAbsolute(path) || relative(directory, target).startsWith('..') || path.split(/[\\/]/u).includes('.git')) throw new Error('Unexpected fixture file path')
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, contents)
  }
  runFixtureGit(directory, 'add', '-A')
  runFixtureGit(directory, 'commit', '--allow-empty', '-qm', options.message ?? 'Baseline')
}

async function initializeOriginRemote(repo: string, remote: string, options: GitRepositoryOptions): Promise<void> {
  const branch = options.branch ?? 'main'
  await initializeBareGitRepository(remote, options)
  runFixtureGit(repo, 'remote', 'add', 'origin', remote)
  runFixtureGit(repo, 'push', '-q', '-u', 'origin', branch)
  runFixtureGit(repo, 'remote', 'set-head', 'origin', branch)
}

async function cloneConfiguredRepository(root: string, remote: string, target: string, options: GitRepositoryOptions): Promise<void> {
  // Apply the rule during clone's initial fetch, before configureGitRepository() can see its metadata.
  runFixtureGit(root, 'clone', '--no-hardlinks', '--template=', '--origin', 'origin', '--config', 'maintenance.auto=false', '--config', 'gc.auto=0', '-q', '-b', options.branch ?? 'main', remote, target)
  await configureGitRepository(target, options)
}

async function addRemote(root: string, repo: string, options: GitRepositoryOptions) {
  const remote = join(root, 'remote.git'), other = join(root, 'other')
  if (options.remote || options.secondClone) {
    await initializeOriginRemote(repo, remote, options)
    if (options.secondClone) await cloneConfiguredRepository(root, remote, other, options)
  }
  return { remote, other }
}

export async function initializeBareGitRepository(directory: string, options: GitRepositoryOptions = {}): Promise<void> {
  await mkdir(directory, { recursive: true })
  runFixtureGit(directory, 'init', '--template=', '--bare', '-q', '-b', options.branch ?? 'main')
  await configureGitRepository(directory, options, true)
}

async function ownedRoot() {
  const root = await mkdtemp(join(tmpdir(), 'sotto-git-fixture-'))
  return { root, dispose: async () => {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes('sotto-git-fixture-')) throw new Error('Unexpected fixture directory')
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } }
}

/** Every call owns a separate repository, remote and optional clone. */
export async function ownedGitRepository(options: GitRepositoryOptions = {}) {
  const owner = await ownedRoot()
  const repo = join(owner.root, 'repo')
  try {
    await initializeGitRepository(repo, options)
    const remotes = await addRemote(owner.root, repo, options)
    return { ...owner, repo, ...remotes, git: (...args: string[]) => runFixtureGit(repo, ...args) }
  } catch (error) { await owner.dispose(); throw error }
}

export interface SeedRepositorySnapshot {
  repo: string
  commit: string
  tree: string
  headRef: string
  objects: readonly string[]
  indexSha256: string
  configSha256: string
  files: ReadonlyArray<{ path: string; sha256: string }>
}

export interface RepositoryCopyExpectation {
  commit?: string
  objects?: readonly string[]
  refs?: ReadonlyArray<readonly [string, string]>
  symbolicRefs?: ReadonlyArray<readonly [string, string]>
  indexSha256?: string
  configSha256?: string
  files?: ReadonlyArray<{ path: string; sha256: string }>
}

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex')

/** Captures a seed repository's commit, tree, symbolic HEAD, reachable objects, index/config digests, and tracked-file digests once. */
export async function captureSeedSnapshot(repo: string): Promise<SeedRepositorySnapshot> {
  const [commit, tree, headRef] = runFixtureGit(repo, 'rev-parse', 'HEAD', 'HEAD^{tree}', '--symbolic-full-name', 'HEAD').trim().split(/\r?\n/u) as [string, string, string | undefined]
  if (!headRef || !headRef.startsWith('refs/')) throw new Error(`Seed repository at ${repo} has a detached HEAD.`)
  const objects = runFixtureGit(repo, 'rev-list', '--objects', '--all').trim().split(/\r?\n/u).filter(Boolean).map(line => line.split(' ')[0]!)
  const [indexBytes, configBytes] = await Promise.all([readFile(join(repo, '.git', 'index')), readFile(join(repo, '.git', 'config'))])
  const tracked = runFixtureGit(repo, 'ls-files', '-z').split('\0').filter(Boolean)
  const files = await Promise.all(tracked.map(async path => ({ path, sha256: sha256(await readFile(join(repo, path))) })))
  return { repo, commit, tree, headRef, objects, indexSha256: sha256(indexBytes), configSha256: sha256(configBytes), files }
}

/**
 * Refuses a repository copy Git would not see as the seed: a copy cut short (a full disk) without an error can leave a
 * folder whose Git looks above it for a repository, or one whose HEAD, index, config, objects, or tracked files are gone.
 */
export async function assertWholeRepositoryCopy(
  repo: string,
  tree: string,
  expected: RepositoryCopyExpectation = {},
): Promise<void> {
  const refuse = (what: string, cause?: unknown): never => { throw new Error(`The repository copy at ${repo} is incomplete: ${what}. Nothing ran in it; free some disk space, then run the test again.`, cause === undefined ? undefined : { cause }) }
  let indexBytes: Buffer
  try {
    indexBytes = await readFile(join(repo, '.git', 'index'))
  } catch (error) {
    return refuse('.git/index is missing', error)
  }
  if (indexBytes.byteLength < 12 || indexBytes.subarray(0, 4).toString('ascii') !== 'DIRC' || (expected.indexSha256 !== undefined && sha256(indexBytes) !== expected.indexSha256)) {
    refuse('.git/index is truncated or corrupted')
  }
  let configBytes: Buffer
  try {
    configBytes = await readFile(join(repo, '.git', 'config'))
  } catch (error) {
    return refuse('.git/config is missing', error)
  }
  if (expected.configSha256 !== undefined && sha256(configBytes) !== expected.configSha256) {
    refuse('.git/config is truncated or corrupted')
  }
  for (const file of expected.files ?? []) {
    let content: Buffer
    try { content = await readFile(join(repo, file.path)) } catch (error) { return refuse(`tracked file ${file.path} is missing`, error) }
    if (sha256(content) !== file.sha256) refuse(`tracked file ${file.path} is truncated or corrupted`)
  }
  const requiredObjects = expected.objects ?? []
  const requiredRefs = expected.refs ?? []
  const requiredSymbolicRefs = expected.symbolicRefs ?? []
  let found: string[]
  try {
    found = runFixtureGit(
      repo,
      'rev-parse',
      '--absolute-git-dir',
      'HEAD^{tree}',
      ...(expected.commit ? ['HEAD'] : []),
      ...requiredObjects.map(oid => `${oid}^{object}`),
      ...requiredRefs.map(([ref]) => `${ref}^{commit}`),
      ...(requiredSymbolicRefs.length > 0 ? ['--symbolic-full-name', ...requiredSymbolicRefs.map(([ref]) => ref)] : []),
    ).trim().split(/\r?\n/u)
  } catch (error) {
    return refuse(requiredObjects.length === 0 && requiredRefs.length === 0 && requiredSymbolicRefs.length === 0 ? 'Git cannot read its HEAD' : 'Git cannot read its HEAD, refs, or reachable objects', error)
  }
  if (comparablePath(found[0] ?? '') !== comparablePath(join(repo, '.git'))) refuse(`Git found the repository at ${found[0]} instead of its own`)
  if (found[1] !== tree) refuse('its HEAD is not the seed\'s')
  let offset = 2
  if (expected.commit) {
    if (found[offset] !== expected.commit) refuse('its HEAD commit is not the seed\'s')
    offset++
  }
  for (let i = 0; i < requiredObjects.length; i++) {
    if (found[offset + i] !== requiredObjects[i]) refuse('its object database is missing reachable objects')
  }
  offset += requiredObjects.length
  for (let i = 0; i < requiredRefs.length; i++) {
    const [ref, expectedCommit] = requiredRefs[i]!
    if (found[offset + i] !== expectedCommit) refuse(`its ${ref} is not the seed's`)
  }
  offset += requiredRefs.length
  for (let i = 0; i < requiredSymbolicRefs.length; i++) {
    const [ref, target] = requiredSymbolicRefs[i]!
    const actual = found[offset + i]
    if (actual !== target) refuse(`its ${ref} points to ${!actual || actual === ref ? 'detached' : actual} instead of ${target}`)
  }
}
const comparablePath = (path: string): string => {
  let real = path
  try { real = realpathSync.native(path) } catch { /* Compared as written. */ }
  return process.platform === 'win32' ? resolve(real).toLowerCase() : resolve(real)
}

/** Awaits every operation before rethrowing the first failure, so cleanup never races a still-writing sibling. */
export async function allSettledOrThrow(operations: ReadonlyArray<Promise<unknown>>): Promise<void> {
  const results = await Promise.allSettled(operations)
  const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failed) throw failed.reason
}

/** Refuses a copied bare repository Git would not see as the seed's bare remote on `branch` at `commit`/`tree`. */
export async function assertWholeBareRepositoryCopy(bareRepo: string, branch: string, commit: string, tree: string, requiredObjects: readonly string[] = [], configSha256?: string): Promise<void> {
  const refuse = (what: string, cause?: unknown): never => { throw new Error(`The bare repository copy at ${bareRepo} is incomplete: ${what}. Nothing ran in it; free some disk space, then run the test again.`, cause === undefined ? undefined : { cause }) }
  if (!(await lstat(join(bareRepo, 'HEAD')).then(() => true, () => false))) refuse('HEAD is missing')
  let configBytes: Buffer
  try { configBytes = await readFile(join(bareRepo, 'config')) } catch (error) { return refuse('config is missing', error) }
  if (configSha256 !== undefined && sha256(configBytes) !== configSha256) refuse('config is truncated or corrupted')
  let found: string[]
  try {
    found = runFixtureGit(bareRepo, 'rev-parse', '--absolute-git-dir', '--is-bare-repository', 'HEAD', 'HEAD^{tree}', ...requiredObjects.map(oid => `${oid}^{object}`), '--symbolic-full-name', 'HEAD').trim().split(/\r?\n/u)
  } catch (error) {
    return refuse(requiredObjects.length === 0 ? 'Git cannot read its HEAD' : 'Git cannot read its HEAD or reachable objects', error)
  }
  if (comparablePath(found[0] ?? '') !== comparablePath(bareRepo)) refuse(`Git found the repository at ${found[0]} instead of its own`)
  if (found[1] !== 'true') refuse('it is not a bare repository')
  if (found[2] !== commit || found[3] !== tree) refuse(`its HEAD is not the seed's`)
  for (let i = 0; i < requiredObjects.length; i++) {
    if (found[4 + i] !== requiredObjects[i]) refuse('its object database is missing reachable objects')
  }
  const symbolicHead = found[4 + requiredObjects.length]
  if (symbolicHead !== `refs/heads/${branch}`) refuse(`its HEAD points to ${symbolicHead || 'detached'} instead of refs/heads/${branch}`)
}

/** Refuses seed metadata that would link mutable state outside the copied directory. */
export async function assertSafeSeedMetadata(gitDirectory: string): Promise<void> {
  if (!(await lstat(gitDirectory)).isDirectory()) throw new Error('Cannot copy linked-worktree metadata')
  for (const entry of ['worktrees', 'commondir', 'objects/info/alternates']) {
    if (await lstat(join(gitDirectory, entry)).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })) throw new Error('Cannot copy linked repository metadata')
  }
}

/** Atomically claims a fresh directory beneath the real temporary directory so concurrent copies never collide. */
async function claimFreshTempDestination(target: string): Promise<string> {
  const resolved = resolve(target)
  const tempRoot = comparablePath(tmpdir())
  const parent = dirname(resolved)
  let ancestor = parent
  while (!existsSync(ancestor)) {
    const next = dirname(ancestor)
    if (next === ancestor) break
    ancestor = next
  }
  const rel = relative(tempRoot, comparablePath(ancestor))
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`Refusing to copy repository outside the temporary directory: ${resolved}`)
  try {
    await mkdir(resolved)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Refusing to overwrite existing destination: ${resolved}`, { cause: error })
    throw error
  }
  return resolved
}

/** Copies a validated seed repository into an atomically claimed fresh directory beneath the temporary directory. */
export async function copyVerifiedSeedRepository(
  source: SeedRepositorySnapshot,
  target: string,
  requiredRefs: ReadonlyArray<readonly [string, string]> = [],
): Promise<void> {
  await assertSafeSeedMetadata(join(source.repo, '.git'))
  const claimed = await claimFreshTempDestination(target)
  try {
    await cp(source.repo, claimed, { recursive: true, dereference: false })
    await assertWholeRepositoryCopy(claimed, source.tree, {
      commit: source.commit,
      objects: source.objects,
      refs: requiredRefs,
      symbolicRefs: [['HEAD', source.headRef]],
      indexSha256: source.indexSha256,
      configSha256: source.configSha256,
      files: source.files,
    })
  } catch (error) {
    await rm(claimed, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
    throw error
  }
}

/**
 * Make once in beforeAll, dispose in afterAll. Only copies are exposed: linked worktrees are refused, and cached
 * remote/second-clone baselines are copied per caller with `origin` rewritten to the caller's own remote.
 * Calls never share mutable repository state. Intended only for repeated, identical initial commits.
 */
export async function gitRepositorySeed(options: Omit<GitRepositoryOptions, 'remote' | 'secondClone'> = {}) {
  const seed = await ownedGitRepository(options)
  const branch = options.branch ?? 'main'
  let snapshot: SeedRepositorySnapshot
  try {
    snapshot = await captureSeedSnapshot(seed.repo)
  } catch (error) {
    await seed.dispose()
    throw error
  }
  const { commit, tree, headRef, objects, indexSha256, configSha256, files } = snapshot
  let disposed = false
  let remoteAttempt = 0
  let otherAttempt = 0
  let remoteSeedPromise: Promise<{ root: string; repo: string; repoConfigSha256: string; remote: string; remoteConfigSha256: string }> | null = null
  let otherSeedPromise: Promise<SeedRepositorySnapshot> | null = null

  const ensureRemoteSeed = (): Promise<{ root: string; repo: string; repoConfigSha256: string; remote: string; remoteConfigSha256: string }> => {
    if (!remoteSeedPromise) {
      const remoteRoot = join(seed.root, `with-remote-${++remoteAttempt}`)
      remoteSeedPromise = (async () => {
        const repo = join(remoteRoot, 'repo')
        const remote = join(remoteRoot, 'remote.git')
        await mkdir(remoteRoot, { recursive: true })
        await copyVerifiedSeedRepository(snapshot, repo)
        await initializeOriginRemote(repo, remote, options)
        const [repoConfigBytes, remoteConfigBytes] = await Promise.all([readFile(join(repo, '.git', 'config')), readFile(join(remote, 'config'))])
        return { root: remoteRoot, repo, repoConfigSha256: sha256(repoConfigBytes), remote, remoteConfigSha256: sha256(remoteConfigBytes) }
      })().catch(async error => {
        await rm(remoteRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
        remoteSeedPromise = null
        throw error
      })
    }
    return remoteSeedPromise
  }

  const ensureOtherSeed = (): Promise<SeedRepositorySnapshot> => {
    if (!otherSeedPromise) {
      let other = ''
      otherSeedPromise = (async () => {
        const { root: remoteRoot, remote } = await ensureRemoteSeed()
        other = join(remoteRoot, `other-${++otherAttempt}`)
        await cloneConfiguredRepository(remoteRoot, remote, other, options)
        return captureSeedSnapshot(other)
      })().catch(async error => {
        if (other) await rm(other, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
        otherSeedPromise = null
        throw error
      })
    }
    return otherSeedPromise
  }

  const copyInto = async (target: string): Promise<void> => {
    if (disposed) throw new Error('Cannot copy from a disposed Git repository seed')
    await copyVerifiedSeedRepository(snapshot, target)
  }

  return {
    commit,
    tree,
    headRef,
    objects,
    indexSha256,
    configSha256,
    files,
    copyInto,
    dispose: async () => {
      disposed = true
      await Promise.allSettled([remoteSeedPromise, otherSeedPromise])
      await seed.dispose()
    },
    copy: async (remotes: Pick<GitRepositoryOptions, 'remote' | 'secondClone'> = {}) => {
      if (disposed) throw new Error('Cannot copy from a disposed Git repository seed')
      const owner = await ownedRoot()
      const repo = join(owner.root, 'repo')
      const remote = join(owner.root, 'remote.git')
      const other = join(owner.root, 'other')
      try {
        if (!remotes.remote && !remotes.secondClone) {
          await copyInto(repo)
          return { ...owner, repo, remote, other, git: (...args: string[]) => runFixtureGit(repo, ...args) }
        }
        const seeded = await ensureRemoteSeed()
        const seededOther = remotes.secondClone ? await ensureOtherSeed() : null
        await Promise.all([
          assertSafeSeedMetadata(join(seeded.repo, '.git')),
          assertSafeSeedMetadata(seeded.remote),
          ...(seededOther ? [assertSafeSeedMetadata(join(seededOther.repo, '.git'))] : []),
        ])
        await allSettledOrThrow([
          cp(seeded.repo, repo, { recursive: true, dereference: false }),
          cp(seeded.remote, remote, { recursive: true, dereference: false }),
          ...(seededOther ? [cp(seededOther.repo, other, { recursive: true, dereference: false })] : []),
        ])
        let rewrittenRepoConfigSha256 = ''
        let rewrittenOtherConfigSha256 = ''
        await allSettledOrThrow([
          rewriteOriginUrl(repo, remote, seeded.remote, seeded.repoConfigSha256).then(digest => { rewrittenRepoConfigSha256 = digest }),
          ...(seededOther ? [rewriteOriginUrl(other, remote, seeded.remote, seededOther.configSha256).then(digest => { rewrittenOtherConfigSha256 = digest })] : []),
        ])
        const upstreamRefs: ReadonlyArray<readonly [string, string]> = [[`refs/remotes/origin/${branch}`, commit], ['refs/remotes/origin/HEAD', commit]]
        const originHeadTarget = `refs/remotes/origin/${branch}`
        await assertWholeRepositoryCopy(repo, tree, {
          commit,
          objects,
          refs: upstreamRefs,
          symbolicRefs: [['HEAD', headRef], ['refs/remotes/origin/HEAD', originHeadTarget]],
          indexSha256,
          configSha256: rewrittenRepoConfigSha256,
          files,
        })
        await assertWholeBareRepositoryCopy(remote, branch, commit, tree, objects, seeded.remoteConfigSha256)
        if (seededOther) {
          await assertWholeRepositoryCopy(other, seededOther.tree, {
            commit: seededOther.commit,
            objects: seededOther.objects,
            refs: upstreamRefs,
            symbolicRefs: [['HEAD', seededOther.headRef], ['refs/remotes/origin/HEAD', originHeadTarget]],
            indexSha256: seededOther.indexSha256,
            configSha256: rewrittenOtherConfigSha256,
            files: seededOther.files,
          })
        }
        return { ...owner, repo, remote, other, git: (...args: string[]) => runFixtureGit(repo, ...args) }
      } catch (error) { await owner.dispose(); throw error }
    },
  }
}
