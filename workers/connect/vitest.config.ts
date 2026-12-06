import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      // A small budget, so a test can spend past it.
      miniflare: { bindings: { DAILY_BYTE_BUDGET: String(4 * 1024 * 1024) } },
    }),
  ],
})
