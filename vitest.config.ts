import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Some tests start the built program, so it has to be the current one.
    globalSetup: ['test/build.ts'],
    // Several start real programs, which takes a while on a busy Windows machine.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
