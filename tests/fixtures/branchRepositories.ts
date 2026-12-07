import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll } from 'vitest'
import { allSettledOrThrow, assertSafeSeedMetadata, assertWholeRepositoryCopy, captureSeedSnapshot, configureGitRepository, rewriteOriginUrl, type SeedRepositorySnapshot } from './gitRepository'

/** Git run in a test repository as a fixed author, its output trimmed. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'init.defaultBranch=main', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args], { cwd, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GIT_AUTHOR_NAME: 'Sotto test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Sotto test', GIT_COMMITTER_EMAIL: 'test@example.invalid' } }).trim()
}

export async function commitFile(cwd: string, name: string, content: string | Buffer, message = 'Change ' + name): Promise<string> {
  await writeFile(join(cwd, name), content)
  git(cwd, 'add', name)
  git(cwd, 'commit', '-q', '-m', message)
  return git(cwd, 'rev-parse', 'HEAD')
}

/** Random bytes Git cannot compress, so a bundle carrying them is at least this large. */
export const incompressible = (bytes: number): Buffer => randomBytes(bytes)

interface MachineSeed { root: string; laptop: SeedRepositorySnapshot; forge: SeedRepositorySnapshot; dispose: () => Promise<void> }
let machineSeedPromise: Promise<MachineSeed> | null = null

afterAll(async () => {
  const pending = machineSeedPromise
  machineSeedPromise = null
  if (!pending) return
  const seed = await pending.catch(() => null)
  if (seed) await seed.dispose()
})

const machineOptions = { identity: { name: 'Sotto test', email: 'test@example.invalid' }, inheritLineEndings: true } as const

function getMachineSeed(): Promise<MachineSeed> {
  if (!machineSeedPromise) {
    machineSeedPromise = (async () => {
      const root = await mkdtemp(join(tmpdir(), 'sotto-branch-moves-seed-'))
      const dispose = () => dirname(root) === tmpdir() ? rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) : Promise.resolve()
      try {
        const laptop = join(root, 'laptop'), forge = join(root, 'forge')
        git(root, 'init', '--template=', '-q', laptop)
        await configureGitRepository(laptop, machineOptions)
        await commitFile(laptop, 'README.md', '# Project\n', 'Start the project')
        await commitFile(laptop, 'app.txt', 'one\n', 'Add the app')
        const laptopSnapshot = await captureSeedSnapshot(laptop)
        git(root, 'clone', '--no-hardlinks', '--template=', '--origin', 'origin', '-q', laptop, forge)
        await configureGitRepository(forge, machineOptions)
        const forgeSnapshot = await captureSeedSnapshot(forge)
        return { root, laptop: laptopSnapshot, forge: forgeSnapshot, dispose }
      } catch (error) {
        await dispose()
        throw error
      }
    })().catch(error => { machineSeedPromise = null; throw error })
  }
  return machineSeedPromise
}

/**
 * Two clones of one project, as the laptop and forge each keep one: `laptop` and `forge` share `main`'s history, each with
 * `main` checked out, and each has a data folder of Sotto's own for staging and records.
 */
export async function twoMachines() {
  const seed = await getMachineSeed()
  const root = await mkdtemp(join(tmpdir(), 'sotto-branch-moves-'))
  const close = () => dirname(root) === tmpdir() ? rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) : Promise.resolve()
  const laptop = join(root, 'laptop'), forge = join(root, 'forge')
  try {
    await Promise.all([
      assertSafeSeedMetadata(join(seed.laptop.repo, '.git')),
      assertSafeSeedMetadata(join(seed.forge.repo, '.git')),
    ])
    await allSettledOrThrow([
      cp(seed.laptop.repo, laptop, { recursive: true, dereference: false }),
      cp(seed.forge.repo, forge, { recursive: true, dereference: false }),
    ])
    const rewrittenForgeConfigSha256 = await rewriteOriginUrl(forge, laptop, seed.laptop.repo, seed.forge.configSha256)
    await assertWholeRepositoryCopy(laptop, seed.laptop.tree, {
      commit: seed.laptop.commit,
      objects: seed.laptop.objects,
      symbolicRefs: [['HEAD', seed.laptop.headRef]],
      indexSha256: seed.laptop.indexSha256,
      configSha256: seed.laptop.configSha256,
      files: seed.laptop.files,
    })
    await assertWholeRepositoryCopy(forge, seed.forge.tree, {
      commit: seed.forge.commit,
      objects: seed.forge.objects,
      refs: [['refs/remotes/origin/main', seed.forge.commit], ['refs/remotes/origin/HEAD', seed.forge.commit]],
      symbolicRefs: [['HEAD', seed.forge.headRef], ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main']],
      indexSha256: seed.forge.indexSha256,
      configSha256: rewrittenForgeConfigSha256,
      files: seed.forge.files,
    })
  } catch (error) {
    await close()
    throw error
  }
  return {
    root, laptop, forge,
    data: (machine: 'laptop' | 'forge') => ({ stagingDirectory: join(root, machine + '-data', 'branch-moves'), recordsPath: join(root, machine + '-data', 'branch-moves.json') }),
    /** What a move must leave alone: the checked-out branch, its commit, the index and working tree, and every branch. */
    untouched: (repository: string) => ({ head: git(repository, 'symbolic-ref', 'HEAD'), commit: git(repository, 'rev-parse', 'HEAD'),
      status: git(repository, 'status', '--porcelain'), branches: git(repository, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads') }),
    close,
  }
}
