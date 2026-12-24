import { defineConfig } from 'tsup'

export default defineConfig({
  clean: true,
  entry: ['src/index.ts'],
  format: ['esm'],
  // The published package has no dependencies: what it uses is inside it.
  noExternal: [/.*/],
  platform: 'node',
  target: 'node22',
})
