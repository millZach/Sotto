import { lingui } from '@lingui/vite-plugin'
import { configDefaults, defineConfig } from 'vitest/config'

import { DurationShardSequencer } from './tests/shardSequencer'
import { optInExcludes } from './tests/vitestExcludes'

export default defineConfig({
  // The same macro transform and catalogs the app is built with; tests/setup.ts shows English (ADR-0123).
  plugins: [lingui({ macroTransform: true })],
  test: {
    // Pure Node by default; DOM/renderer suites opt in explicitly with `// @vitest-environment jsdom`.
    environment: 'node',
    include: ['tests/**/*.{test,spec}.?(c|m)[jt]s?(x)'],
    exclude: [...configDefaults.exclude, 'tests/e2e/**', '**/.worktrees/**', '.claude/**', ...optInExcludes(process.env)],
    // Refuses a temporary folder inside a Git repository before any test makes a folder there (`tests/globalSetup.ts`).
    globalSetup: ['./tests/globalSetup.ts'],
    setupFiles: ['./tests/setup.ts'],
    // --shard splits by each file's recorded time, so CI's six shards end together (tests/shardSequencer.ts).
    sequence: { sequencer: DurationShardSequencer },
    // Waiting is not the assertion. A two-core CI runner with two workers on it takes several times
    // longer over a provider round trip or a child process start than a developer machine does, and a
    // deadline that expires there describes the machine, not the code: what is being tested still
    // fails, only later, when it is genuinely wrong. The slowest test that passed on the runner took
    // 5.3 s, so the default test deadline is three times that, and a poll gets a third of a test.
    testTimeout: 15_000,
    hookTimeout: 15_000,
    expect: { poll: { timeout: 5_000 } },
  },
})
