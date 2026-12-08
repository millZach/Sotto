// @vitest-environment node
/*
 * The macOS CI shards partition apps/ios/Tests/SottoUITests with apps/ios/Scripts/ui-shard.py.
 * Checking the script here catches parser regressions, duplicate or dropped tests and skipped-suite
 * drift on every pull request without waiting for a macOS runner.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const scriptPath = resolve(import.meta.dirname, '../../../apps/ios/Scripts/ui-shard.py')
const ciWorkflowPath = resolve(import.meta.dirname, '../../../.github/workflows/ci.yml')

function findPython3() {
  for (const bin of ['python3', 'python']) {
    const probe = spawnSync(bin, ['-c', 'import sys; assert sys.version_info >= (3, 10)'], { encoding: 'utf8' })
    if (probe.status === 0) return bin
  }
  return null
}

const python = findPython3()

function runShard(args) {
  if (!python) throw new Error('Python 3.10+ is required to run ui-shard.py')
  return spawnSync(python, [scriptPath, ...args], { encoding: 'utf8' })
}

describe.skipIf(!python)('iOS UI test sharding script', () => {
  it('partitions every active FocusJourneyTests method across two shards for small and large phones', () => {
    const verify = runShard(['--verify', '2'])
    expect(verify.status, verify.stderr).toBe(0)

    for (const phone of ['small', 'large']) {
      const s1 = runShard(['1/2', '--phone', phone])
      const s2 = runShard(['2/2', '--phone', phone])
      expect(s1.status, s1.stderr).toBe(0)
      expect(s2.status, s2.stderr).toBe(0)
      const list1 = s1.stdout.trim().split(/\r?\n/)
      const list2 = s2.stdout.trim().split(/\r?\n/)
      const set1 = new Set(list1)
      const set2 = new Set(list2)
      expect(set1.size).toBe(list1.length)
      expect(set2.size).toBe(list2.length)
      for (const id of set1) expect(set2.has(id)).toBe(false)
      const combined = new Set([...set1, ...set2])
      expect(combined.size).toBeGreaterThanOrEqual(70)
      for (const id of combined) {
        expect(id).toMatch(/^-only-testing:SottoUITests\/FocusJourneyTests\/test/)
      }
    }
  })

  it('emits the single-source skip list for unsharded runs', () => {
    const res = runShard(['--skip-args'])
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout.trim().split(/\r?\n/)).toEqual([
      '-skip-testing:SottoUITests/PerformanceJourneyTests',
      '-skip-testing:SottoUITests/DuoCaptureTests',
      '-skip-testing:SottoUITests/DuoJourneyTests',
    ])
  })

  it('parses Swift classes, extensions, nested comments, raw strings and string interpolations safely', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sotto-ui-shard-'))
    try {
      writeFileSync(join(dir, 'SampleTests.swift'), [
        'import XCTest',
        '// class CommentedTests: XCTestCase { func testCommentedOut() {} }',
        '/*',
        'class BlockTests: XCTestCase {',
        '    /* nested comment */',
        '    func testNestedComment() {}',
        '}',
        '*/',
        '@MainActor final class SampleTests: XCTestCase {',
        '    let s = "hello \\(dict["k"] ?? "} func testInString() {}") world"',
        '    let raw = #"raw } func testInRawString() {}"#',
        '    let multi = """',
        '    func testInMultiline() {}',
        '    """',
        '    private func testPrivateHelper() {}',
        '    fileprivate func testFileprivateHelper() {}',
        '    func testAlpha() throws {',
        '        func testNestedInsideMethod() {}',
        '    }',
        '    func testBeta() async throws',
        '    {',
        '    }',
        '}',
        'extension SampleTests {',
        '    func testGammaFromExtension() {}',
        '}',
        'final class DuoCaptureTests: XCTestCase {',
        '    func testSkippedClass() {}',
        '}',
      ].join('\n'), 'utf8')

      const s1 = runShard(['1/2', '--tests-dir', dir])
      const s2 = runShard(['2/2', '--tests-dir', dir])
      expect(s1.status, s1.stderr).toBe(0)
      expect(s2.status, s2.stderr).toBe(0)
      const all = [
        ...s1.stdout.trim().split(/\r?\n/),
        ...s2.stdout.trim().split(/\r?\n/),
      ].sort()
      expect(all).toEqual([
        '-only-testing:SottoUITests/SampleTests/testAlpha',
        '-only-testing:SottoUITests/SampleTests/testBeta',
        '-only-testing:SottoUITests/SampleTests/testGammaFromExtension',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('discovers multi-line class headers, custom XCTestCase subclasses and extended regex literals containing braces', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sotto-ui-shard-nits-'))
    try {
      writeFileSync(join(dir, 'BaseJourneyTests.swift'), [
        'import XCTest',
        'class BaseJourneyTests:',
        '    XCTestCase',
        '{',
        '    let extendedRegex = #/\\{bar\\}/#',
        '    let division = a / b / c',
        '    func testOnBase() {}',
        '}',
      ].join('\n'), 'utf8')
      writeFileSync(join(dir, 'ChildJourneyTests.swift'), [
        'import XCTest',
        '@MainActor final class ChildJourneyTests:',
        '    BaseJourneyTests',
        '{',
        '    func testOnChild() {}',
        '}',
      ].join('\n'), 'utf8')

      const s1 = runShard(['1/2', '--tests-dir', dir])
      const s2 = runShard(['2/2', '--tests-dir', dir])
      expect(s1.status, s1.stderr).toBe(0)
      expect(s2.status, s2.stderr).toBe(0)
      const all = [
        ...s1.stdout.trim().split(/\r?\n/),
        ...s2.stdout.trim().split(/\r?\n/),
      ].sort()
      expect(all).toEqual([
        '-only-testing:SottoUITests/BaseJourneyTests/testOnBase',
        '-only-testing:SottoUITests/ChildJourneyTests/testOnChild',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails loudly on unclosed or extra closing braces instead of silently dropping tests', () => {
    const dir1 = mkdtempSync(join(tmpdir(), 'sotto-ui-shard-unbalanced-'))
    const dir2 = mkdtempSync(join(tmpdir(), 'sotto-ui-shard-extra-close-'))
    try {
      writeFileSync(join(dir1, 'BrokenTests.swift'), [
        'import XCTest',
        'final class BrokenTests: XCTestCase {',
        '    func testOne() {',
        '}',
      ].join('\n'), 'utf8')
      const res1 = runShard(['1/2', '--tests-dir', dir1])
      expect(res1.status).not.toBe(0)
      expect(res1.stderr).toContain('unbalanced braces')

      writeFileSync(join(dir2, 'ExtraCloseTests.swift'), [
        'import XCTest',
        'final class ExtraCloseTests: XCTestCase {',
        '    func testOne() {}',
        '}',
        '}',
      ].join('\n'), 'utf8')
      const res2 = runShard(['1/2', '--tests-dir', dir2])
      expect(res2.status).not.toBe(0)
      expect(res2.stderr).toContain('unexpected closing brace')
    } finally {
      rmSync(dir1, { recursive: true, force: true })
      rmSync(dir2, { recursive: true, force: true })
    }
  })

  it('keeps IOS_UI_SHARDS in ci.yml aligned with every per-phone shard job and its SHARD spec', () => {
    const workflow = readFileSync(ciWorkflowPath, 'utf8')
    const shardCountMatch = workflow.match(/IOS_UI_SHARDS:\s*'(\d+)'/)
    expect(shardCountMatch).not.toBeNull()
    const declared = Number(shardCountMatch[1])
    for (const phone of ['small', 'large']) {
      const jobPattern = new RegExp(`^  ios-${phone}-(\\d+):([\\s\\S]*?)(?=^  [a-z][\\w-]*:|(?![\\s\\S]))`, 'gm')
      const seen = new Set()
      for (const match of workflow.matchAll(jobPattern)) {
        const index = Number(match[1])
        const block = match[2]
        seen.add(index)
        expect(block).toContain(`SHARD: ${index}/${declared}`)
        expect(block).toContain(`SHARD_INDEX: '${index}'`)
      }
      expect(seen.size).toBe(declared)
      for (let i = 1; i <= declared; i += 1) {
        expect(seen.has(i)).toBe(true)
      }
    }
  })

  it('rejects out-of-range and malformed shard specs', () => {
    for (const bad of ['0/2', '3/2', '1/0', 'abc']) {
      const res = runShard([bad])
      expect(res.status).not.toBe(0)
    }
  })
})
