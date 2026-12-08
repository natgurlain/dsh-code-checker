import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.spec.ts'],
    // Real compilers start in these tests; on a busy machine that can take
    // many seconds. A genuinely hung test still fails.
    testTimeout: 60_000,
  },
})
