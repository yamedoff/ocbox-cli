import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { baselineFailures, inspectImports } from './check-import-boundaries.mjs'

const roots = []
const checkerPath = fileURLToPath(new URL('./check-import-boundaries.mjs', import.meta.url))
const zeroBaseline = { schemaVersion: 1 }

function fixture(sources) {
  const root = mkdtempSync(join(tmpdir(), 'ocbox-import-graph-'))
  roots.push(root)
  for (const [name, source] of Object.entries(sources)) {
    const path = join(root, 'src', name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, source)
  }
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})

test('type-only modules and external packages do not create runtime violations', () => {
  const root = fixture({
    'a.ts':
      "import type { B } from './b.js'\nimport { type C } from './c.js'\nexport type A = B | C\n",
    'b.ts': "export type B = string\nexport const load = () => import('@oclif/core')\n",
    'c.ts': "export type C = number\nexport { type B } from './b.js'\n",
  })
  const report = inspectImports(root)
  assert.equal(report.runtimeEdgeCount, 0)
  assert.deepEqual(report.cyclicComponents, [])
  assert.deepEqual(report.packageBoundaryBypasses, [])
  assert.deepEqual(report.unresolvedAliases, [])
  assert.deepEqual(baselineFailures(report, zeroBaseline), [])
})

test('barrels and dynamic imports cannot hide a runtime cycle', () => {
  const root = fixture({
    'a.ts': "import type { value } from './c/index.js'\nimport './b.js'\n",
    'b.ts': "export * from './c/index.js'\n",
    'c/index.ts': "export const value = () => import('../a.js')\n",
    'd.ts': "import type { value } from './a.js'\nexport type D = typeof value\n",
  })
  const report = inspectImports(root)
  assert.equal(report.runtimeEdgeCount, 3)
  assert.deepEqual(
    report.cyclicComponents.map((component) => component.files),
    [['src/a.ts', 'src/b.ts', 'src/c/index.ts']],
  )
  assert.equal(baselineFailures(report, zeroBaseline).length, 2)
})

test('package /src/ bypasses and opaque dynamic imports fail ratchet counts', () => {
  const root = fixture({
    'a.ts':
      "import type { Identity } from 'opencloudbox/src/auth/identity.js'\nimport '@scope/package/src/internal.js'\nexport type A = Identity\n",
    'b.ts': 'export const load = (name: string) => import(name)\n',
    'c.ts': "import { readFile } from 'node:fs'\nexport const read = readFile\n",
  })
  const report = inspectImports(root)
  assert.deepEqual(report.packageBoundaryBypasses, [
    { file: 'src/a.ts', line: 1, specifier: 'opencloudbox/src/auth/identity.js' },
    { file: 'src/a.ts', line: 2, specifier: '@scope/package/src/internal.js' },
  ])
  assert.deepEqual(report.opaqueDynamicImports, [{ file: 'src/b.ts', line: 1 }])
  assert.equal(baselineFailures(report, zeroBaseline).length, 2)
})

test('tsconfig paths and package imports expose aliased runtime cycles', () => {
  const root = fixture({
    'a.ts': "import '#alias/internal/b.js'\n",
    'internal/b.ts': "import '#package/directory'\n",
    'directory/index.ts': "import '../a.js'\n",
  })
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        paths: { '#alias/*': ['./src/*'] },
      },
    }),
  )
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      type: 'module',
      imports: { '#package/directory': './src/directory/index.js' },
    }),
  )
  const report = inspectImports(root)
  assert.equal(report.runtimeEdgeCount, 3)
  assert.deepEqual(report.unresolvedAliases, [])
  assert.deepEqual(
    report.cyclicComponents.map((component) => component.files),
    [['src/a.ts', 'src/directory/index.ts', 'src/internal/b.ts']],
  )
  assert.equal(baselineFailures(report, zeroBaseline).length, 2)
})

test('an unresolved configured alias fails closed', () => {
  const root = fixture({
    'a.ts': "import '#internal/missing.js'\n",
    'b.ts': "import './a.js'\n",
  })
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        paths: { '#internal/*': ['./src/internal/*'] },
      },
    }),
  )
  const report = inspectImports(root)
  assert.deepEqual(report.unresolvedAliases, [
    { file: 'src/a.ts', line: 1, specifier: '#internal/missing.js' },
  ])
  assert.deepEqual(baselineFailures(report, zeroBaseline), ['unresolvedAliases=1 must be zero'])
})

test('an upward-edited baseline cannot authorize a real cycle', () => {
  const root = fixture({
    'a.ts': "import { b } from './b.js'\nexport const a = b\n",
    'b.ts': "import { a } from './a.js'\nexport const b = a\n",
  })
  const report = inspectImports(root)
  assert.equal(baselineFailures(report, zeroBaseline).length, 2)
  const raisedBaseline = {
    schemaVersion: 1,
    maxima: { cyclicComponents: 1, cyclicFiles: 2 },
  }
  assert.throws(
    () => baselineFailures(report, raisedBaseline),
    /Baseline maxima cannot authorize violations; every count must be zero/,
  )
})

test('malformed source exits nonzero with a clear file diagnostic', () => {
  const root = fixture({ 'a.ts': "import { from './b.js'\n", 'b.ts': 'export const b = 1\n' })
  const result = spawnSync(process.execPath, [checkerPath, '--root', root], {
    encoding: 'utf8',
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /src\/a\.ts: TypeScript parse failed/)
})
