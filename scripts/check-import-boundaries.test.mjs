import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, test } from 'node:test'
import { baselineFailures, inspectImports } from './check-import-boundaries.mjs'

const roots = []
const zeroBaseline = {
  schemaVersion: 1,
  maxima: {
    cyclicComponents: 0,
    cyclicFiles: 0,
    packageBoundaryBypasses: 0,
    opaqueDynamicImports: 0,
  },
}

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
  assert.equal(baselineFailures(report, { schemaVersion: 1, maxima: {} }).length, 4)
})
