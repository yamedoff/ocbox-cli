import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    coverage: {
      enabled: false,
    },
    include: ['test/**/*.test.ts'],
    // Interactive tests run 8-12 sequential filesystem (lock/store/scan)
    // operations. A fixed 5s per-test budget tripped under parallel worker
    // load on Windows, so multi-op suites need a roomier machine-agnostic
    // ceiling; real hangs still surface through liveness-sensitive locks.
    testTimeout: 30_000,
    // Hook timeouts default to 10s independently of testTimeout. On a busy
    // Windows runner a beforeEach that creates a temp home, writes config,
    // logs in and seeds sessions (snapshot.test.ts, manifest.test.ts) has
    // exceeded 10s and failed the run even though the same steps pass inside
    // a test. Give hooks the same ceiling as the tests they set up.
    hookTimeout: 30_000,
  },
})
