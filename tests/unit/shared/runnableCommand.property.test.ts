import { describe, expect, it } from 'vitest'

import {
  hasForbiddenControl,
  RUNNABLE_LANGUAGES,
  runnableBlock,
  runnableInline,
  terminalInputFor,
} from '../../../src/shared/runnableCommand'
import { assertProperty, pickCoveringAll, type SeededRng } from './seededProperty'

/**
 * Property tests for runnable command detection, forbidden control rejection,
 * transcript prompt stripping, and terminal input formatting
 * (src/shared/runnableCommand.ts, ADR-0139, 9cb506b08, 948062d58, d134d1b02, 0efe5d8af).
 *
 * Historical bug classes covered:
 * - Invisible characters (ZWSP, ZWNJ, BOM, Bidi overrides), tabs, carriage returns, ESC sequences,
 *   and Unicode line/paragraph separators slipping past inline or block checks (especially at leading
 *   or trailing positions if trimming happened before control checks).
 * - Secondary `> ` prompts (like npm script headers `> sotto@1.0.0 test`) executing alongside `$ ` or
 *   PowerShell `PS> ` prompts instead of being discarded as output.
 * - Unprompted `console` / `terminal` transcript blocks running raw output lines.
 * - Inline JS/TS/Python statements, function calls `foo(x)`, lone names, or UI breadcrumbs (`›`, `→`)
 *   being misclassified as runnable commands, or PowerShell cmdlets / `$(...)` shell substitutions being rejected.
 */

const FORBIDDEN_CLASSES = [
  'nul',
  'tab',
  'cr',
  'esc',
  'c0-other',
  'del',
  'c1',
  'bidi',
  'format-cf',
  'line-sep',
  'para-sep',
] as const
type ForbiddenClass = (typeof FORBIDDEN_CLASSES)[number]

const FORBIDDEN_SAMPLES: Readonly<Record<ForbiddenClass, readonly string[]>> = {
  nul: ['\u0000'],
  tab: ['\t'],
  cr: ['\r'],
  esc: ['\u001b'],
  'c0-other': ['\u0001', '\u0007', '\u0008', '\u000b', '\u000c', '\u001f'],
  del: ['\u007f'],
  c1: ['\u0080', '\u0085', '\u009b', '\u009f'],
  bidi: ['\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069'],
  'format-cf': ['\u200b', '\u200c', '\u200d', '\u2060', '\ufeff'],
  'line-sep': ['\u2028'],
  'para-sep': ['\u2029'],
}

const POSITIONS = ['leading', 'middle', 'trailing'] as const
type InsertPosition = (typeof POSITIONS)[number]

const SHELL_LANGS = ['bash', 'sh', 'zsh', 'shell', 'cmd'] as const
const POWERSHELL_LANGS = ['powershell', 'pwsh', 'ps1'] as const
const TRANSCRIPT_LANGS = ['console', 'terminal'] as const
const NON_RUNNABLE_LANGS = [undefined, '', 'ts', 'typescript', 'json', 'text', 'diff', 'mermaid', 'python', 'output'] as const

const SAFE_COMMANDS = [
  'git status',
  'npm run typecheck',
  'ls -la | wc -l',
  'echo "hello world" && git log -n 1',
  "grep 'owl' docs/guide.md ; true",
  'echo `uname -s`',
  'vitest run tests/unit/shared/mods.test.ts',
] as const

const SAFE_OUTPUT_LINES = [
  'On branch main',
  'PASS  tests/unit/shared/mods.test.ts',
  '  Mode | Monitor',
  '==> Pouring jq',
  'nothing to commit',
] as const

function varyCaseAndPad(rng: SeededRng, lang: string): string {
  const cased = rng.bool() ? lang.toUpperCase() : rng.bool() ? `${lang[0]!.toUpperCase()}${lang.slice(1)}` : lang
  return rng.bool(0.4) ? ` ${cased} ` : cased
}

function buildTranscript(
  rng: SeededRng,
  promptPrefixes: readonly string[],
  extraOutput: readonly string[],
): { readonly code: string; readonly expected: string } {
  const cmds = Array.from({ length: Math.max(promptPrefixes.length, rng.int(2, 3)) }, () => rng.pick(SAFE_COMMANDS))
  const lines: string[] = [...extraOutput]
  for (let index = 0; index < cmds.length; index++) {
    const prefix = promptPrefixes[index % promptPrefixes.length]!
    lines.push(`${prefix}${cmds[index]!}`)
    lines.push(...extraOutput)
    lines.push(rng.pick(SAFE_OUTPUT_LINES))
  }
  return { code: lines.join('\n'), expected: cmds.join('\n') }
}

function injectAtPosition(text: string, bad: string, pos: InsertPosition): string {
  if (pos === 'leading') return `${bad}${text}`
  if (pos === 'trailing') return `${text}${bad}`
  return `${text.slice(0, 3)}${bad}${text.slice(3)}`
}

const FORBIDDEN_PAIRS: readonly { readonly cls: ForbiddenClass; readonly pos: InsertPosition }[] =
  FORBIDDEN_CLASSES.flatMap(cls => POSITIONS.map(pos => ({ cls, pos })))

describe('runnableCommand security and parsing properties', () => {
  it('rejects every class of forbidden control, invisible, bidi, and separator character at any position', () => {
    const seenPairs = new Set<(typeof FORBIDDEN_PAIRS)[number]>()

    interface ControlCase {
      readonly base: string
      readonly injected: string
      readonly transcriptWithBadOutput: string
      readonly lang: string
    }

    assertProperty<ControlCase>({
      name: 'hasForbiddenControl, runnableBlock, and runnableInline refuse all 33 forbidden class x position pairs',
      seed: 0x708c3301,
      trials: 140,
      generate: rng => {
        const pair = pickCoveringAll(rng, FORBIDDEN_PAIRS, seenPairs)
        const bad = rng.pick(FORBIDDEN_SAMPLES[pair.cls])
        const base = rng.pick(SAFE_COMMANDS)
        const injected = injectAtPosition(base, bad, pair.pos)
        // Exercise the same class x position pair inside discarded transcript output lines as well.
        const badOutputLine = injectAtPosition('output line', bad, pair.pos)
        const transcriptWithBadOutput = `$ ${base}\n${badOutputLine}`
        const lang = rng.pick([...RUNNABLE_LANGUAGES])
        return { base, injected, transcriptWithBadOutput, lang }
      },
      check: ({ base, injected, transcriptWithBadOutput, lang }) => {
        expect(hasForbiddenControl(base)).toBe(false)
        expect(hasForbiddenControl(`${base}\n${base}`)).toBe(false)

        expect(hasForbiddenControl(injected)).toBe(true)
        expect(runnableInline(injected)).toBeNull()
        expect(runnableBlock(injected, lang)).toBeNull()
        expect(runnableBlock(transcriptWithBadOutput, lang)).toBeNull()
      },
    })
    expect(seenPairs.size).toBe(FORBIDDEN_PAIRS.length)
  })

  it('extracts shell and transcript blocks with exact prompt precedence and round-trips through terminalInputFor', () => {
    const blockModes = [
      'non-runnable-lang',
      'blank-block',
      'script-plain',
      'dollar-transcript-drops-gt',
      'ps-transcript-drops-gt',
      'gt-only-transcript',
      'unprompted-transcript-null',
      'ps-var-in-ps1-not-prompt',
      'ps-prompt-in-bash-stays-verbatim',
    ] as const
    type BlockMode = (typeof blockModes)[number]
    const seen = new Set<BlockMode>()

    interface BlockCase {
      readonly code: string
      readonly language: string | undefined
      readonly expected: string | null
    }

    assertProperty<BlockCase>({
      name: 'runnableBlock language gating, prompt precedence, and terminalInputFor round-trip',
      seed: 0x708c3302,
      trials: 160,
      generate: (rng: SeededRng) => {
        const mode = pickCoveringAll(rng, blockModes, seen)

        if (mode === 'non-runnable-lang') {
          return {
            code: rng.pick(SAFE_COMMANDS),
            language: rng.pick(NON_RUNNABLE_LANGS),
            expected: null,
          }
        }
        if (mode === 'blank-block') {
          return {
            code: rng.stringFrom([' ', '  ', '\n'], 0, 8),
            language: rng.pick([...SHELL_LANGS, ...POWERSHELL_LANGS]),
            expected: null,
          }
        }
        if (mode === 'script-plain') {
          // Include indentation and an interior blank line so stripping either fails verbatim script preservation.
          const cmds = ['if true; then', `  ${rng.pick(SAFE_COMMANDS)}`, '', `  ${rng.pick(SAFE_COMMANDS)}`, 'fi']
          const leadingBlank = rng.bool() ? '   \n' : ''
          const trailingBlank = rng.bool() ? '\n  ' : ''
          return {
            code: `${leadingBlank}${cmds.join('\n')}${trailingBlank}`,
            language: varyCaseAndPad(rng, rng.pick([...SHELL_LANGS, ...POWERSHELL_LANGS])),
            expected: cmds.join('\n'),
          }
        }
        if (mode === 'dollar-transcript-drops-gt') {
          // Place a `> ` npm header line before the first `$ ` prompt too, so choosing whichever prompt appears first fails.
          const { code, expected } = buildTranscript(
            rng,
            ['$ '],
            [`> sotto@1.0.0 ${rng.pick(['test', 'lint', 'build'])}`],
          )
          return {
            code,
            language: varyCaseAndPad(rng, rng.pick([...SHELL_LANGS, ...TRANSCRIPT_LANGS, ...POWERSHELL_LANGS])),
            expected,
          }
        }
        if (mode === 'ps-transcript-drops-gt') {
          // Mix both `$ ` and `PS>` / `PS C:\>` / `PS C:\work\repo>` prompts in one PowerShell transcript since POWERSHELL_PROMPTS[0] accepts both together.
          const psPrefix = rng.pick(['PS> ', 'PS C:\\> ', `PS C:\\work\\${rng.pick(['repo', 'app'])}> `])
          const { code, expected } = buildTranscript(rng, [psPrefix, '$ '], ['> npm run sub-step'])
          return {
            code,
            language: varyCaseAndPad(rng, rng.pick(POWERSHELL_LANGS)),
            expected,
          }
        }
        if (mode === 'gt-only-transcript') {
          const { code, expected } = buildTranscript(rng, ['> '], [])
          return {
            code,
            language: varyCaseAndPad(rng, rng.pick([...SHELL_LANGS, ...TRANSCRIPT_LANGS, ...POWERSHELL_LANGS])),
            expected,
          }
        }
        if (mode === 'unprompted-transcript-null') {
          const lines = Array.from({ length: rng.int(1, 3) }, () => rng.pick(SAFE_OUTPUT_LINES))
          return {
            code: lines.join('\n'),
            language: varyCaseAndPad(rng, rng.pick(TRANSCRIPT_LANGS)),
            expected: null,
          }
        }
        if (mode === 'ps-var-in-ps1-not-prompt') {
          // `$env:FOO = "bar"` has no space after `$`, so it is NOT a `$ ` prompt line.
          const lines = ['$env:NODE_ENV = "test"', rng.pick(SAFE_COMMANDS)]
          return {
            code: lines.join('\n'),
            language: varyCaseAndPad(rng, rng.pick(POWERSHELL_LANGS)),
            expected: lines.join('\n'),
          }
        }
        // In non-PowerShell languages, `PS> ...` is not a shell prompt and stays verbatim.
        const line = `PS> ${rng.pick(SAFE_COMMANDS)}`
        return {
          code: line,
          language: varyCaseAndPad(rng, rng.pick(SHELL_LANGS)),
          expected: line,
        }
      },
      check: ({ code, language, expected }) => {
        const result = runnableBlock(code, language)
        expect(result).toBe(expected)

        if (result !== null) {
          const typed = terminalInputFor(result)
          expect(typed.includes('\n')).toBe(false)
          expect(typed.endsWith('\r')).toBe(true)
          expect(typed.slice(0, -1).split('\r').join('\n')).toBe(result)
        }
      },
    })
    expect(seen.size).toBe(blockModes.length)
  })

  it('classifies runnableInline commands accurately across shell commands, paths, cmdlets, code statements, calls, and breadcrumbs', () => {
    const inlineModes = [
      'multi-word-command',
      'shell-subst-allowed',
      'path-only-allowed',
      'cmdlet-lone',
      'cmdlet-with-args',
      'lone-word-rejected',
      'code-keyword-rejected',
      'call-syntax-rejected',
      'breadcrumb-rejected',
      'multiline-rejected',
      'bad-cmdlet-casing-rejected',
      'blank-rejected',
    ] as const
    type InlineMode = (typeof inlineModes)[number]
    const seen = new Set<InlineMode>()

    const codeKeywords = ['const', 'let', 'var', 'return', 'await', 'async', 'if', 'else', 'for', 'while', 'do', 'switch',
      'case', 'function', 'class', 'import', 'export', 'from', 'new', 'typeof', 'def', 'print', 'yield'] as const

    const acceptedPools: Readonly<Partial<Record<InlineMode, readonly string[]>>> = {
      'multi-word-command': SAFE_COMMANDS,
      'shell-subst-allowed': ['echo $(date)', 'kill $(lsof -t -i:3000)', 'git rev-parse $(echo HEAD)'],
      'path-only-allowed': ['./build.sh', '../scripts/check.sh', '/usr/local/bin/sotto', '~/bin/setup.sh'],
      'cmdlet-lone': ['Get-Date', 'Get-ChildItem', 'Clear-Host', 'Restart-Service'],
      'cmdlet-with-args': ['Get-ChildItem -Recurse', 'Set-Location C:\\work', 'Invoke-WebRequest https://example.com'],
    }

    assertProperty<{ readonly input: string; readonly expected: string | null }>({
      name: 'runnableInline classification invariants',
      seed: 0x708c3303,
      trials: 160,
      generate: rng => {
        const mode = pickCoveringAll(rng, inlineModes, seen)
        const padL = rng.bool(0.4) ? '  ' : ''
        const padR = rng.bool(0.4) ? '  ' : ''

        const accepted = acceptedPools[mode]
        if (accepted !== undefined) {
          const cmd = rng.pick(accepted)
          return { input: `${padL}${cmd}${padR}`, expected: cmd }
        }
        if (mode === 'lone-word-rejected') {
          const word = rng.pick(['true', 'santa', 'git', 'src/shared/mods.ts', 'package.json'])
          return { input: `${padL}${word}${padR}`, expected: null }
        }
        if (mode === 'code-keyword-rejected') {
          const kw = rng.pick(codeKeywords)
          return { input: `${padL}${kw} value = 1${padR}`, expected: null }
        }
        if (mode === 'call-syntax-rejected') {
          const expr = rng.pick(['fetch(url)', 'useOwlFeature()', 'node -e console.log(1)', 'foo(bar) baz'])
          return { input: `${padL}${expr}${padR}`, expected: null }
        }
        if (mode === 'breadcrumb-rejected') {
          const sep = rng.bool() ? '›' : '→'
          return { input: `git ${sep} status`, expected: null }
        }
        if (mode === 'multiline-rejected') {
          const cmd = rng.pick(SAFE_COMMANDS)
          return { input: rng.bool() ? `${cmd}\n` : `${cmd}\nrm -rf /`, expected: null }
        }
        if (mode === 'bad-cmdlet-casing-rejected') {
          return { input: rng.pick(['Get-childitem', 'GET-DATE', 'Mode | Lockdown', 'Settings General']), expected: null }
        }
        if (mode === 'blank-rejected') {
          return { input: rng.stringFrom([' ', '  '], 0, 4), expected: null }
        }
        throw new Error(`Unhandled inline mode: ${mode}`)
      },
      check: ({ input, expected }) => {
        expect(runnableInline(input)).toBe(expected)
      },
    })
    expect(seen.size).toBe(inlineModes.length)
  })
})
