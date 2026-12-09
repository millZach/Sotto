// @vitest-environment node

import { allSettledOrThrow, assertSafeSeedMetadata, assertWholeRepositoryCopy, gitRepositorySeed } from './gitRepository'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, lstat, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, afterEach, expect } from 'vitest'
import { runWorktreeGit as git, ThreadWorktrees } from '../../src/main/agents/threadWorktrees'

type RepositorySeed = Awaited<ReturnType<typeof gitRepositorySeed>>

export const fixtureIdentityConfig = { name: 'Fixture', email: 'fixture@example.invalid' } as const
export const fixtureIdentity = ['-c', `user.name=${fixtureIdentityConfig.name}`, '-c', `user.email=${fixtureIdentityConfig.email}`] as const

export interface SubmoduleProjectSnapshot {
  readonly project: string
  readonly commit: string
  readonly tree: string
  readonly headRef: string
  readonly objects: readonly string[]
  readonly indexSha256: string
  readonly configSha256: string
  readonly files: ReadonlyArray<{ readonly path: string; readonly sha256: string }>
}

export interface SubmoduleProjectSeed extends SubmoduleProjectSnapshot {
  readonly dispose: () => Promise<void>
}

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex')

/** Creates a temp root with a guarded, retry-tolerant cleanup matching gitRepository's Windows lock handling. */
export async function makeWorktreeSeedRoot(prefix = 'sotto-worktree-seed-'): Promise<{ readonly root: string; readonly dispose: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const dispose = async () => {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes(prefix)) throw new Error('Unsafe fixture cleanup')
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  return { root, dispose }
}

/** Captures a whole-copy snapshot for a superproject containing gitlink submodule entries (skipping non-file entries). */
export async function captureSubmoduleProjectSnapshot(project: string): Promise<SubmoduleProjectSnapshot> {
  await assertSafeSeedMetadata(join(project, '.git'))
  const [commit, tree, headRef] = (await git(project, ['rev-parse', 'HEAD', 'HEAD^{tree}', '--symbolic-full-name', 'HEAD'])).trim().split(/\r?\n/u) as [string, string, string]
  if (!headRef || !headRef.startsWith('refs/')) throw new Error(`Seed repository at ${project} has a detached HEAD.`)
  const objects = (await git(project, ['rev-list', '--objects', '--all'])).trim().split(/\r?\n/u).filter(Boolean).map(line => line.split(' ')[0]!)
  const [indexBytes, configBytes] = await Promise.all([readFile(join(project, '.git', 'index')), readFile(join(project, '.git', 'config'))])
  const tracked = (await git(project, ['ls-files', '-z'])).split('\0').filter(Boolean)
  const files: Array<{ path: string; sha256: string }> = []
  for (const path of tracked) {
    const stat = await lstat(join(project, path))
    if (stat.isFile()) files.push({ path, sha256: sha256(await readFile(join(project, path))) })
  }
  return { project, commit, tree, headRef, objects, indexSha256: sha256(indexBytes), configSha256: sha256(configBytes), files }
}

function runGitWithInput(cwd: string, args: readonly string[], input: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|CONFIG_PARAMETERS)$/u.test(key)) delete env[key]
  }
  return execFileSync('git', args, { cwd, env, input, windowsHide: true, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
}

/** Creates an unpushed commit adding a real file blob on `ref` without mutating the repository's checkout or index. */
export async function commitPrivateFileOnRef(
  repo: string,
  parent: string,
  filename: string,
  content: string,
  message: string,
  ref: string,
): Promise<string> {
  const existing = (await git(repo, ['ls-tree', parent])).trimEnd()
  if (existing.split(/\r?\n/u).some(line => line.endsWith(`\t${filename}`))) throw new Error(`Parent tree already contains ${filename}`)
  const blob = runGitWithInput(repo, ['hash-object', '-w', '--stdin'], content).trim()
  const treeInput = existing ? `${existing}\n100644 blob ${blob}\t${filename}\n` : `100644 blob ${blob}\t${filename}\n`
  const tree = runGitWithInput(repo, ['mktree'], treeInput).trim()
  const commit = (await git(repo, [...fixtureIdentity, 'commit-tree', tree, '-p', parent, '-m', message])).trim()
  await git(repo, ['update-ref', ref, commit])
  return commit
}

async function addCommittedSubmodule(project: string, origin: string, moduleName: string): Promise<void> {
  await git(project, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--name', moduleName, origin, 'module'])
  await git(project, [...fixtureIdentity, 'commit', '-am', 'Add module'])
}

let projectSeedPromise: Promise<RepositorySeed> | null = null
let moduleOriginSeedPromise: Promise<RepositorySeed> | null = null
let submoduleProjectSeedPromise: Promise<SubmoduleProjectSeed> | null = null

const getProjectSeed = (): Promise<RepositorySeed> => {
  if (!projectSeedPromise) {
    projectSeedPromise = gitRepositorySeed({ files: { 'tracked.txt': 'committed baseline' } })
      .catch(error => { projectSeedPromise = null; throw error })
  }
  return projectSeedPromise
}

const getModuleOriginSeed = (): Promise<RepositorySeed> => {
  if (!moduleOriginSeedPromise) {
    moduleOriginSeedPromise = gitRepositorySeed({ files: { 'module.txt': 'published baseline' }, message: 'Module baseline', identity: fixtureIdentityConfig })
      .catch(error => { moduleOriginSeedPromise = null; throw error })
  }
  return moduleOriginSeedPromise
}

/**
 * Immutable project repository with a committed `module` submodule pointing to a shared read-only origin, built once
 * per test file so submodule tests copy the superproject instead of repeating `git submodule add`.
 */
export const submoduleProjectSeed = (): Promise<SubmoduleProjectSeed> => {
  if (!submoduleProjectSeedPromise) {
    submoduleProjectSeedPromise = (async () => {
      const seedRoot = await makeWorktreeSeedRoot()
      try {
        const origin = join(seedRoot.root, 'module-origin')
        const project = join(seedRoot.root, 'project')
        await (await getModuleOriginSeed()).copyInto(origin)
        await (await getProjectSeed()).copyInto(project)
        await addCommittedSubmodule(project, origin, 'module')
        const snapshot = await captureSubmoduleProjectSnapshot(project)
        return { ...snapshot, dispose: seedRoot.dispose }
      } catch (error) {
        await seedRoot.dispose().catch(() => undefined)
        throw error
      }
    })().catch(error => { submoduleProjectSeedPromise = null; throw error })
  }
  return submoduleProjectSeedPromise
}

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes('sotto-worktree-test-')) throw new Error('Unsafe fixture cleanup')
    await rm(root, { recursive: true, force: true })
  }
})
afterAll(async () => {
  const pending: Array<Promise<{ dispose(): Promise<void> } | null> | null> = [projectSeedPromise, moduleOriginSeedPromise, submoduleProjectSeedPromise]
  projectSeedPromise = null
  moduleOriginSeedPromise = null
  submoduleProjectSeedPromise = null
  const seeds = await Promise.all(pending.map(seedPromise => seedPromise?.catch(() => null) ?? Promise.resolve(null)))
  await allSettledOrThrow(seeds.filter((seed): seed is { dispose(): Promise<void> } => seed !== null).map(seed => seed.dispose()))
})
export async function fixture(commit = true) {
  const root = await mkdtemp(join(tmpdir(), 'sotto-worktree-test-')); roots.push(root)
  const project = join(root, 'project')
  if (commit) await (await getProjectSeed()).copyInto(project)
  else { await mkdir(project); await git(project, ['init']) } // This scenario deliberately has no initial commit.
  return { root, project, service: new ThreadWorktrees(root) }
}
/** Copies a prebuilt superproject seed into an owned per-test root and verifies the copy with `assertWholeRepositoryCopy`. */
export async function fixtureFromSeed(seed: SubmoduleProjectSnapshot) {
  await assertSafeSeedMetadata(join(seed.project, '.git'))
  const root = await mkdtemp(join(tmpdir(), 'sotto-worktree-test-')); roots.push(root)
  const project = join(root, 'project')
  await cp(seed.project, project, { recursive: true, dereference: false })
  await assertWholeRepositoryCopy(project, seed.tree, {
    commit: seed.commit,
    objects: seed.objects,
    symbolicRefs: [['HEAD', seed.headRef]],
    indexSha256: seed.indexSha256,
    configSha256: seed.configSha256,
    files: seed.files,
  })
  return { root, project, service: new ThreadWorktrees(root) }
}
export async function submoduleHistoryFixture(reference: 'branch' | 'tag' | 'no-remote' | 'deinitialized-branch' | 'deinitialized-tag' = 'branch', moduleName = 'module') {
  let f: Awaited<ReturnType<typeof fixture>>
  if (moduleName === 'module') {
    f = await fixtureFromSeed(await submoduleProjectSeed())
  } else {
    f = await fixture()
    const origin = join(f.root, 'module-origin')
    await (await getModuleOriginSeed()).copyInto(origin)
    await addCommittedSubmodule(f.project, origin, moduleName)
  }
  const a = await f.service.ensure(await f.service.allocate(f.project, 'independent'))
  await git(a.path!, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'])
  const module = join(a.path!, 'module')
  const [recorded, gitDirectory] = (await git(module, ['rev-parse', 'HEAD', '--absolute-git-dir'])).trim().split(/\r?\n/u) as [string, string]
  const ref = reference === 'tag' || reference === 'deinitialized-tag' ? 'refs/tags/private-save' : 'refs/heads/private'
  const privateCommit = await commitPrivateFileOnRef(module, recorded, 'private.txt', 'unpublished module commit', 'Private module work', ref)
  if (reference === 'no-remote') await git(module, ['remote', 'remove', 'origin'])
  if (reference.startsWith('deinitialized-')) await git(a.path!, ['submodule', 'deinit', '--', 'module'])
  return { ...f, a, module, gitDirectory, privateCommit }
}
/** Removes only a test-owned checkout under the fixture root; the production implementation has no removal path. */
export async function removeTestCheckout(root: string, path: string) {
  expect(resolve(path).startsWith(resolve(root) + '\\') || resolve(path).startsWith(resolve(root) + '/')).toBe(true)
  await rm(path, { recursive: true })
}
