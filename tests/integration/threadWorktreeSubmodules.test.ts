// @vitest-environment node

import { allSettledOrThrow, assertSafeSeedMetadata, initializeGitRepository } from '../fixtures/gitRepository'
import { lstat, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fetchHeadSource, runWorktreeGit as git, ThreadWorktrees } from '../../src/main/agents/threadWorktrees'

import {
  captureSubmoduleProjectSnapshot,
  commitPrivateFileOnRef,
  fixture,
  fixtureFromSeed,
  fixtureIdentity,
  fixtureIdentityConfig,
  makeWorktreeSeedRoot,
  submoduleHistoryFixture,
  submoduleProjectSeed,
  type SubmoduleProjectSeed,
} from '../fixtures/threadWorktreeFixture'

interface FetchedByHashSeed extends SubmoduleProjectSeed {
  readonly origin: string
  readonly published: string
}

// Seeds below are built once per test file and point `.gitmodules` at shared read-only origins that no test mutates;
// every superproject copy is still verified by `fixtureFromSeed` via `assertWholeRepositoryCopy`.
let fetchedByHashSeed: FetchedByHashSeed | undefined
let recursiveProjectSeed: SubmoduleProjectSeed | undefined

beforeAll(async () => {
  const buildFetchedByHash = async (): Promise<FetchedByHashSeed> => {
    const fetched = await makeWorktreeSeedRoot('sotto-submodule-seed-')
    try {
      const origin = join(fetched.root, 'module-origin')
      const project = join(fetched.root, 'project')
      await initializeGitRepository(origin, { files: { 'module.txt': 'published baseline' }, message: 'Module baseline', identity: fixtureIdentityConfig })
      const tree = (await git(origin, ['rev-parse', 'HEAD^{tree}'])).trim()
      const published = (await git(origin, [...fixtureIdentity, 'commit-tree', tree, '-p', 'HEAD', '-m', 'Published on no branch'])).trim()
      await git(origin, ['update-ref', 'refs/pull/1/head', published])
      expect((await git(origin, ['rev-parse', 'refs/pull/1/head'])).trim()).toBe(published)
      await assertSafeSeedMetadata(join(origin, '.git'))
      await initializeGitRepository(project, { files: { 'tracked.txt': 'committed baseline' } })
      await git(project, ['-c', 'protocol.file.allow=always', 'submodule', 'add', origin, 'module'])
      await git(join(project, 'module'), ['-c', 'protocol.file.allow=always', 'fetch', 'origin', published])
      await git(join(project, 'module'), ['checkout', '--detach', published])
      await git(project, ['add', 'module'])
      await git(project, [...fixtureIdentity, 'commit', '-m', 'Add module at a commit on no branch'])
      const snapshot = await captureSubmoduleProjectSnapshot(project)
      return { ...snapshot, origin, published, dispose: fetched.dispose }
    } catch (error) {
      await fetched.dispose()
      throw error
    }
  }

  const buildRecursive = async (): Promise<SubmoduleProjectSeed> => {
    const recursive = await makeWorktreeSeedRoot('sotto-submodule-seed-')
    try {
      const childOrigin = join(recursive.root, 'child-origin')
      const moduleOrigin = join(recursive.root, 'module-origin')
      const project = join(recursive.root, 'project')
      await initializeGitRepository(childOrigin, { files: { 'child.txt': 'committed child' }, message: 'Child', identity: fixtureIdentityConfig })
      await initializeGitRepository(moduleOrigin, { files: { 'module.txt': 'committed' }, message: 'Module', identity: fixtureIdentityConfig })
      await git(moduleOrigin, ['-c', 'protocol.file.allow=always', 'submodule', 'add', childOrigin, 'child'])
      await git(moduleOrigin, [...fixtureIdentity, 'commit', '-am', 'Add child module'])
      await initializeGitRepository(project, { files: { 'tracked.txt': 'committed baseline' } })
      await git(project, ['-c', 'protocol.file.allow=always', 'submodule', 'add', moduleOrigin, 'module'])
      await git(project, [...fixtureIdentity, 'commit', '-am', 'Add module'])
      const snapshot = await captureSubmoduleProjectSnapshot(project)
      return { ...snapshot, dispose: recursive.dispose }
    } catch (error) {
      await recursive.dispose()
      throw error
    }
  }

  const [fetchedResult, recursiveResult, moduleResult] = await Promise.allSettled([buildFetchedByHash(), buildRecursive(), submoduleProjectSeed()])
  if (fetchedResult.status === 'rejected' || recursiveResult.status === 'rejected' || moduleResult.status === 'rejected') {
    const disposals: Array<Promise<void>> = []
    if (fetchedResult.status === 'fulfilled') disposals.push(fetchedResult.value.dispose())
    if (recursiveResult.status === 'fulfilled') disposals.push(recursiveResult.value.dispose())
    await allSettledOrThrow(disposals)
    const failure = [fetchedResult, recursiveResult, moduleResult].find((result): result is PromiseRejectedResult => result.status === 'rejected')!
    throw failure.reason
  }
  fetchedByHashSeed = fetchedResult.value
  recursiveProjectSeed = recursiveResult.value
}, 60_000)

afterAll(async () => {
  const disposals = [fetchedByHashSeed?.dispose(), recursiveProjectSeed?.dispose()].filter((pending): pending is Promise<void> => pending !== undefined)
  fetchedByHashSeed = undefined
  recursiveProjectSeed = undefined
  await allSettledOrThrow(disposals)
})

describe("independent working-copy allocation", () => {
  it.each(['branch', 'tag', 'no-remote'] as const)('requires acknowledgement of clean submodule history outside HEAD (%s)', async reference => {
    const f = await submoduleHistoryFixture(reference)
    expect((await lstat(join(f.module, '.git'))).isFile()).toBe(true)
    expect(await git(f.module, ['status', '--porcelain'])).toBe('')
    const preview = await f.service.reclaimFacts(f.a)
    expect(preview.dirty).toBe(false)
    expect(preview.repositories).toEqual([{ path: 'module/', changeCount: 0, kind: 'repository', unpushedCommitCount: reference === 'no-remote' ? 2 : 1 }])
    expect(preview.ignored).toEqual(['module/'])
    expect(preview.items.find(item => item.path === 'module/')?.fileCount).toBeGreaterThan(0)
    await expect(f.service.reclaim(f.a, { automatic: true })).rejects.toThrow('a rule leaves it alone')
    await expect(f.service.reclaim(f.a)).rejects.toThrow('Choose Remove worktree to review them')
    await expect(f.service.reclaim(f.a, { confirmedItems: preview.items, confirmedIgnored: preview.ignored })).rejects.toThrow('The nested work changed')
    expect((await lstat(f.gitDirectory)).isDirectory()).toBe(true)
    expect(await git(f.module, ['cat-file', '-t', f.privateCommit])).toBe('commit\n')
    expect((await f.service.reclaim(f.a, { confirmedItems: preview.items, confirmedIgnored: preview.ignored, confirmedRepositories: preview.repositories })).reclaimedAt).toBeTruthy()
    await expect(lstat(f.gitDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
  }, 60_000)
  it('rechecks unpublished submodule history inside the registry lane', async () => {
    const f = await submoduleHistoryFixture()
    const preview = await f.service.reclaimFacts(f.a)
    let historyReads = 0
    const service = new ThreadWorktrees(f.root, async (cwd, args) => {
      if (cwd === f.module && args[0] === 'rev-list' && ++historyReads === 2) {
        // Only refs change: the clean checkout and its file count stay the same.
        const tree = (await git(f.module, ['rev-parse', `${f.privateCommit}^{tree}`])).trim()
        const unseen = (await git(f.module, [...fixtureIdentity, 'commit-tree', tree, '-p', f.privateCommit, '-m', 'Unseen module history'])).trim()
        await git(f.module, ['update-ref', 'refs/heads/private', unseen])
      }
      return git(cwd, args)
    })
    await expect(service.reclaim(f.a, { confirmedItems: preview.items, confirmedIgnored: preview.ignored, confirmedRepositories: preview.repositories })).rejects.toThrow('The files changed')
    expect(historyReads).toBe(2)
    expect(await git(f.module, ['cat-file', '-t', f.privateCommit])).toBe('commit\n')
    expect((await lstat(f.gitDirectory)).isDirectory()).toBe(true)
  })
  it.each(['deinitialized-branch', 'deinitialized-tag'] as const)('requires acknowledgement of retained submodule history (%s)', async reference => {
    const f = await submoduleHistoryFixture(reference, reference === 'deinitialized-tag' ? 'kept.history' : 'module')
    await expect(lstat(join(f.module, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await lstat(f.gitDirectory)).isDirectory()).toBe(true)
    const preview = await f.service.reclaimFacts(f.a)
    expect(preview.dirty).toBe(false)
    expect(preview.repositories).toEqual([{ path: 'module/', changeCount: 0, kind: 'repository', unpushedCommitCount: 1 }])
    await expect(f.service.reclaim(f.a, { automatic: true })).rejects.toThrow('a rule leaves it alone')
    await expect(f.service.reclaim(f.a)).rejects.toThrow('Choose Remove worktree to review them')
    expect(await git(f.gitDirectory, ['--git-dir', f.gitDirectory, 'cat-file', '-t', f.privateCommit])).toBe('commit\n')
    expect((await f.service.reclaim(f.a, { confirmedItems: preview.items, confirmedIgnored: preview.ignored, confirmedRepositories: preview.repositories })).reclaimedAt).toBeTruthy()
    await expect(lstat(f.gitDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
  }, 60_000)
  it.each(['published', 'private'] as const)('inspects retained recursive submodule history without its checkout (%s)', async history => {
    const f = await fixtureFromSeed(recursiveProjectSeed!)
    const a = await f.service.ensure(await f.service.allocate(f.project, 'independent'))
    await git(a.path!, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive'])
    const child = join(a.path!, 'module', 'child')
    const [recorded, childDirectory] = (await git(child, ['rev-parse', 'HEAD', '--absolute-git-dir'])).trim().split(/\r?\n/u) as [string, string]
    let privateCommit = ''
    if (history === 'private') {
      privateCommit = await commitPrivateFileOnRef(child, recorded, 'private.txt', 'unpublished child commit', 'Private child work', 'refs/heads/private')
    }
    await git(a.path!, ['submodule', 'deinit', '--', 'module'])
    await expect(lstat(child)).rejects.toMatchObject({ code: 'ENOENT' })
    // Parent deinit retains the child's core.worktree pointing at the removed checkout.
    expect(await readFile(join(childDirectory, 'config'), 'utf8')).toContain('worktree =')
    const preview = await f.service.reclaimFacts(a)
    expect(preview.dirty).toBe(false)
    if (history === 'published') {
      expect(preview.repositories).toEqual([])
      expect(preview.ignored).toEqual([])
      expect((await f.service.reclaim(a, { automatic: true })).reclaimedAt).toBeTruthy()
    } else {
      expect(preview.repositories).toEqual([{ path: '.git/modules/module/modules/child/', changeCount: 0, kind: 'repository', unpushedCommitCount: 1 }])
      expect(preview.items.find(item => item.path === '.git/modules/module/modules/child/')?.fileCount).toBeGreaterThan(0)
      await expect(f.service.reclaim(a, { automatic: true })).rejects.toThrow('a rule leaves it alone')
      await expect(f.service.reclaim(a)).rejects.toThrow('Choose Remove worktree to review them')
      await expect(f.service.reclaim(a, { confirmedItems: preview.items, confirmedIgnored: preview.ignored })).rejects.toThrow('The nested work changed')
      expect(await git(childDirectory, ['--git-dir', childDirectory, '--work-tree', childDirectory, 'cat-file', '-t', privateCommit])).toBe('commit\n')
      expect((await f.service.reclaim(a, { confirmedItems: preview.items, confirmedIgnored: preview.ignored, confirmedRepositories: preview.repositories })).reclaimedAt).toBeTruthy()
    }
    await expect(lstat(childDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
  }, 60_000)
  it.each(['deinitialized', 'checked-out'] as const)("counts a nested repository's own submodule history (%s)", async state => {
    const f = await fixture(), nestedOrigin = await submoduleProjectSeed()
    const a = await f.service.ensure(await f.service.allocate(f.project, 'independent'))
    // A plain read-only clone from the immutable superproject seed inside the worktree: its own commits are all on its remote.
    const nested = join(a.path!, 'nested')
    await git(a.path!, ['-c', 'protocol.file.allow=always', 'clone', '--recurse-submodules', nestedOrigin.project, 'nested'])
    const module = join(nested, 'module')
    const [recorded, moduleDirectory] = (await git(module, ['rev-parse', 'HEAD', '--absolute-git-dir'])).trim().split(/\r?\n/u) as [string, string]
    // Git prints forward slashes, and on a Windows runner a long folder name where the temp path holds the short one.
    const modulesHome = await realpath(join(nested, '.git', 'modules'))
    expect((await realpath(moduleDirectory)).startsWith(modulesHome)).toBe(true)
    const privateCommit = await commitPrivateFileOnRef(module, recorded, 'private.txt', 'unpublished nested module commit', 'Private nested module work', 'refs/heads/private')
    if (state === 'deinitialized') await git(nested, ['submodule', 'deinit', '--', 'module'])
    const preview = await f.service.reclaimFacts(a)
    // The checked-out module has a row of its own; its history is not counted twice.
    expect(preview.repositories).toEqual(state === 'deinitialized'
      ? [{ path: 'nested/', changeCount: 0, kind: 'repository', unpushedCommitCount: 1 }]
      : [{ path: 'nested/', changeCount: 0, kind: 'repository', unpushedCommitCount: 0 }, { path: 'nested/module/', changeCount: 0, kind: 'repository', unpushedCommitCount: 1 }])
    await expect(f.service.reclaim(a, { withUncommittedChanges: true, confirmedItems: preview.items, confirmedIgnored: preview.ignored, confirmedRepositories: preview.repositories.map(row => ({ ...row, unpushedCommitCount: 0 })) })).rejects.toThrow('The nested work changed')
    expect(await git(moduleDirectory, ['--git-dir', moduleDirectory, 'cat-file', '-t', privateCommit])).toBe('commit\n')
    expect((await f.service.reclaim(a, { withUncommittedChanges: true, confirmedItems: preview.items, confirmedIgnored: preview.ignored, confirmedRepositories: preview.repositories })).reclaimedAt).toBeTruthy()
    await expect(lstat(moduleDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
  }, 60_000)
  /**
   * A worktree whose submodule is checked out at a commit its origin keeps under a ref that is not a branch, as
   * GitHub keeps a pull request's head. A clone does not fetch it, so `git submodule update` fetches it by its hash,
   * which leaves it in FETCH_HEAD and on no remote-tracking ref (#687).
   */
  async function fetchedByHashFixture() {
    const seed = fetchedByHashSeed!
    const f = await fixtureFromSeed(seed)
    const { origin, published } = seed
    const a = await f.service.ensure(await f.service.allocate(f.project, 'independent'))
    await git(a.path!, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'])
    const module = join(a.path!, 'module')
    const [head, fetchHeadPath] = (await git(module, ['rev-parse', 'HEAD', '--path-format=absolute', '--git-path', 'FETCH_HEAD'])).trim().split(/\r?\n/u) as [string, string]
    expect(head).toBe(published)
    // What the count read before: the commit on no remote-tracking ref.
    expect(await git(module, ['rev-list', '--count', '--all', '--not', '--remotes'])).toBe('1\n')
    expect(await readFile(fetchHeadPath, 'utf8')).toContain(`'${published}' of `)
    return { ...f, a, origin, module, published, fetchHeadPath }
  }
  it.each(['checked-out', 'deinitialized'] as const)('still counts a submodule commit fetched by its hash, and says it may be on its remote (%s)', async state => {
    const f = await fetchedByHashFixture()
    if (state === 'deinitialized') await git(f.a.path!, ['submodule', 'deinit', '--', 'module'])
    const preview = await f.service.reclaimFacts(f.a)
    expect(preview.repositories).toEqual([{ path: 'module/', changeCount: 0, kind: 'repository', unpushedCommitCount: 1, fetchedByHash: { remote: 'origin', commitCount: 1 } }])
    await expect(f.service.reclaim(f.a, { automatic: true })).rejects.toThrow('a rule leaves it alone')
    await expect(f.service.reclaim(f.a)).rejects.toThrow('Choose Remove worktree to review them')
    if (state === 'checked-out') {
      // A tick given to the note is refused once the note is gone: the row would now say "not on any remote".
      const recorded = await readFile(f.fetchHeadPath, 'utf8')
      await rm(f.fetchHeadPath)
      await expect(f.service.reclaim(f.a, { confirmedItems: preview.items, confirmedIgnored: preview.ignored, confirmedRepositories: preview.repositories })).rejects.toThrow('The nested work changed')
      await writeFile(f.fetchHeadPath, recorded)
      expect((await f.service.reclaim(f.a, { confirmedItems: preview.items, confirmedIgnored: preview.ignored, confirmedRepositories: preview.repositories })).reclaimedAt).toBeTruthy()
    } else {
      // A client from before the note confirms the row without it, having read "1 commit not on any remote".
      const unnoted = preview.repositories.map(row => ({ path: row.path, changeCount: row.changeCount, unpushedCommitCount: row.unpushedCommitCount, kind: row.kind }))
      expect((await f.service.reclaim(f.a, { confirmedItems: preview.items, confirmedIgnored: preview.ignored, confirmedRepositories: unnoted })).reclaimedAt).toBeTruthy()
    }
  }, 60_000)
  it('notes only the commits fetched from another copy', async () => {
    // None of these five FETCH_HEAD attribution cases reclaim the worktree; resetting detached HEAD, FETCH_HEAD and
    // any temporary self remote between cases keeps each sub-case isolated without repeating submodule init five times.
    const f = await fetchedByHashFixture()
    const originalFetchHead = await readFile(f.fetchHeadPath, 'utf8')
    const gitDirectory = (await git(f.module, ['rev-parse', '--absolute-git-dir'])).trim()
    const sources = ['built on it', 'fetched from itself', 'fetched from a folder that is not its remote', 'fetched from a remote at its own path', 'fetched from a remote at its own Git directory'] as const
    for (const [index, source] of sources.entries()) {
      if (index > 0) {
        await git(f.module, ['checkout', '--detach', f.published])
        await writeFile(f.fetchHeadPath, originalFetchHead)
        expect(await git(f.module, ['rev-list', '--count', '--all', '--not', '--remotes']), `${source} (reset)`).toBe('1\n')
      }
      let local: string
      let addedSelfRemote = false
      let elsewhere: string | undefined
      try {
        if (source === 'fetched from a folder that is not its remote') {
          elsewhere = join(f.root, 'elsewhere')
          await git(f.root, ['-c', 'protocol.file.allow=always', 'clone', f.origin, elsewhere])
          await git(elsewhere, ['-c', 'protocol.file.allow=always', 'fetch', 'origin', f.published])
          local = (await git(elsewhere, [...fixtureIdentity, 'commit-tree', `${f.published}^{tree}`, '-p', f.published, '-m', 'Work kept in another folder'])).trim()
          await git(elsewhere, ['update-ref', 'refs/heads/elsewhere', local])
          await git(f.module, ['-c', 'protocol.file.allow=always', 'fetch', '--append', elsewhere, local])
        } else {
          local = (await git(f.module, [...fixtureIdentity, 'commit-tree', `${f.published}^{tree}`, '-p', f.published, '-m', `Local module work (${source})`])).trim()
          // `git pull . <branch>` writes the same kind of record, from the repository itself.
          if (source === 'fetched from itself') await git(f.module, ['-c', 'protocol.file.allow=always', 'fetch', '--append', '.', local])
          if (source.startsWith('fetched from a remote at its own')) {
            // A remote that is the submodule itself, by its path or a file URL: this fetch replaces the record from origin.
            await git(f.module, ['remote', 'add', 'self', source.endsWith('path') ? f.module : pathToFileURL(gitDirectory).href])
            addedSelfRemote = true
            await git(f.module, ['-c', 'protocol.file.allow=always', 'fetch', 'self', f.published, local])
          }
        }
        await git(f.module, ['checkout', '--detach', local])
        const fetchHead = await readFile(f.fetchHeadPath, 'utf8')
        if (source !== 'built on it') expect(fetchHead, source).toContain(`'${local}' of `)
        const preview = await f.service.reclaimFacts(f.a)
        // Both commits stay counted; only the one fetched from origin is noted.
        expect(preview.repositories, source).toEqual([{ path: 'module/', changeCount: 0, kind: 'repository', unpushedCommitCount: 2,
          ...source.startsWith('fetched from a remote at its own') ? {} : { fetchedByHash: { remote: 'origin', commitCount: 1 } } }])
        await expect(f.service.reclaim(f.a, { automatic: true }), source).rejects.toThrow('a rule leaves it alone')
        expect(await git(f.module, ['cat-file', '-t', local]), source).toBe('commit\n')
      } finally {
        if (addedSelfRemote) await git(f.module, ['remote', 'remove', 'self'])
        if (elsewhere) await rm(elsewhere, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  }, 180_000)
  it.each(['clean', 'recursive', 'dirty-hidden'])('reclaims initialized submodules safely (%s)', async mode => {
    const recursive = mode === 'recursive'
    const f = await fixtureFromSeed(recursive ? recursiveProjectSeed! : await submoduleProjectSeed())
    const a = await f.service.ensure(await f.service.allocate(f.project, 'independent'))
    await git(a.path!, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive'])
    if (mode === 'dirty-hidden') {
      await git(a.path!, ['config', 'submodule.module.ignore', 'all'])
      await writeFile(join(a.path!, 'module', 'module.txt'), 'uncommitted module work')
      const facts = await f.service.reclaimFacts(a)
      expect(facts.dirty).toBe(true)
      expect(facts.repositories).toEqual([{ path: 'module/', changeCount: 1, kind: 'repository', unpushedCommitCount: 0 }])
      await expect(f.service.reclaim(a, { automatic: true })).rejects.toThrow('besides installed dependencies')
      expect((await f.service.reclaim(a, { withUncommittedChanges: true, confirmedItems: facts.items, confirmedIgnored: facts.ignored, confirmedRepositories: facts.repositories })).reclaimedAt).toBeTruthy()
      return
    }
    expect((await f.service.reclaimFacts(a)).repositories).toEqual([])
    expect((await f.service.reclaim(a, { automatic: true })).reclaimedAt).toBeTruthy()
  }, 60_000)
})

// What Git 2.55 wrote in FETCH_HEAD for a fetch from each URL, checked with real fetches over a stand-in ssh
// (November 7, 2026). The https forms follow the same rule as ssh's in Git's `transport_anonymize_url`.
describe('a remote URL as FETCH_HEAD names it', () => {
  it.each([
    ['git@github.com:millZach/Sotto.git', 'github.com:millZach/Sotto'],
    ['ssh://git@example.invalid/srv/module.git/', 'ssh://example.invalid/srv/module'],
    ['ssh://user:secret@example.invalid/srv/module.git', 'ssh://example.invalid/srv/module'],
    ['https://user:token@github.com/millZach/Sotto.git', 'https://github.com/millZach/Sotto'],
    ['ssh://example.invalid/srv/a@b/module.git', 'ssh://example.invalid/srv/a@b/module'],
    ['/srv/a@b/module.git/', '/srv/a@b/module'],
    ['C:/Users/a@b/module.git', 'C:/Users/a@b/module'],
    ['../origin/.git', '../origin/'],
    ['a.git', 'a.git'],
  ])('%s', (url, source) => {
    expect(fetchHeadSource(url)).toBe(source)
  })
})
