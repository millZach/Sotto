// @vitest-environment node
/*
 * The macOS CI shards partition apps/ios/Tests/SottoUITests with apps/ios/Scripts/ui-shard.py.
 * Checking the script here catches parser regressions, duplicate or dropped tests and skipped-suite
 * drift on every pull request without waiting for a macOS runner.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const scriptPath = resolve(import.meta.dirname, '../../../apps/ios/Scripts/ui-shard.py')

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

  it('rejects out-of-range and malformed shard specs', () => {
    for (const bad of ['0/2', '3/2', '1/0', 'abc']) {
      const res = runShard([bad])
      expect(res.status).not.toBe(0)
    }
  })
})
