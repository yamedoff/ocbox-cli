import { defineConfig } from 'tsup'

// Helpers are installed at fixed paths without sibling node_modules trees or
// shared chunks, so each must be a self-contained ESM file. They are built after
// the main tsup.config.ts pass and overwrite only their own entry files.
export default defineConfig({
  banner: {
    js: "import { createRequire as __ocboxCreateRequire } from 'node:module';\nconst require = __ocboxCreateRequire(import.meta.url);",
  },
  clean: false,
  dts: false,
  entry: {
    'execution-helper': 'src/execution/helper-main.ts',
    'ocbox-bridge': 'src/bridge/entry.ts',
  },
  format: ['esm'],
  noExternal: [/.*/],
  outDir: 'dist',
  platform: 'node',
  sourcemap: true,
  splitting: false,
  target: 'node24',
})
