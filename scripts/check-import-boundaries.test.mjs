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

test('CommonJS require cannot hide a relative or directory cycle', () => {
  const root = fixture({
    'a.ts': "const { b } = require('./b.js')\nexport const a = b\n",
    'b.ts': "const { a } = require('./a.js')\nexport const b = a\n",
    'c.ts': "const { value } = require('./nested')\nexport { value }\n",
    'nested/index.ts': "const { value } = require('../c.js')\nexport const value = 1\n",
  })
  const report = inspectImports(root)
  assert.equal(report.runtimeEdgeCount, 4)
  assert.deepEqual(
    report.cyclicComponents.map((component) => component.files),
    [
      ['src/a.ts', 'src/b.ts'],
      ['src/c.ts', 'src/nested/index.ts'],
    ],
  )
  assert.equal(baselineFailures(report, zeroBaseline).length, 2)
})

test('mixed ESM, require, and import-equals cycles resolve configured aliases', () => {
  const root = fixture({
    'a.ts': "import { b } from '#alias/b.js'\nexport const a = b\n",
    'b.ts': "const { c } = require('#package/c')\nexport const b = c\n",
    'c/index.ts': "import a = require('../a.js')\nexport const c = a\n",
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
      imports: { '#package/c': './src/c/index.js' },
    }),
  )
  const report = inspectImports(root)
  assert.equal(report.runtimeEdgeCount, 3)
  assert.deepEqual(report.unresolvedAliases, [])
  assert.deepEqual(
    report.cyclicComponents.map((component) => component.files),
    [['src/a.ts', 'src/b.ts', 'src/c/index.ts']],
  )
})

test('runtime import-equals declarations create edges and type-only ones do not', () => {
  const root = fixture({
    'a.ts': "import b = require('./b.js')\nexport const a = b\n",
    'b.ts': "import a = require('./a.js')\nexport const b = a\n",
    'c.ts': "import type a = require('./a.js')\nexport type C = typeof a\n",
    'd.ts': "import type missing = require('./missing.js')\nexport type D = typeof missing\n",
  })
  const report = inspectImports(root)
  assert.equal(report.runtimeEdgeCount, 2)
  assert.deepEqual(
    report.cyclicComponents.map((component) => component.files),
    [['src/a.ts', 'src/b.ts']],
  )
  assert.deepEqual(report.unresolvedAliases, [])
  assert.equal(baselineFailures(report, zeroBaseline).length, 2)
})

test('package /src/ require and import-equals bypasses fail even when type-only', () => {
  const root = fixture({
    'a.ts': "const identity = require('opencloudbox/src/auth/identity.js')\nexport { identity }\n",
    'b.ts': "import identity = require('@scope/package/src/internal.js')\nexport { identity }\n",
    'c.ts':
      "import type identity = require('opencloudbox/src/auth/identity.js')\nexport type C = typeof identity\n",
    'd.ts':
      "const fs = require('node:fs')\nconst core = require('@oclif/core')\nexport { fs, core }\n",
  })
  const report = inspectImports(root)
  assert.deepEqual(report.packageBoundaryBypasses, [
    { file: 'src/a.ts', line: 1, specifier: 'opencloudbox/src/auth/identity.js' },
    { file: 'src/b.ts', line: 1, specifier: '@scope/package/src/internal.js' },
    { file: 'src/c.ts', line: 1, specifier: 'opencloudbox/src/auth/identity.js' },
  ])
  assert.equal(report.runtimeEdgeCount, 0)
  assert.deepEqual(report.unresolvedAliases, [])
  assert.deepEqual(baselineFailures(report, zeroBaseline), [
    'packageBoundaryBypasses=3 must be zero',
  ])
})

test('unresolved internal require and import-equals paths fail closed', () => {
  const root = fixture({
    'a.ts': "const missing = require('./missing.js')\nexport { missing }\n",
    'b.ts': "import missing = require('./also-missing.js')\nexport { missing }\n",
  })
  const report = inspectImports(root)
  assert.deepEqual(report.unresolvedAliases, [
    { file: 'src/a.ts', line: 1, specifier: './missing.js' },
    { file: 'src/b.ts', line: 1, specifier: './also-missing.js' },
  ])
  assert.deepEqual(baselineFailures(report, zeroBaseline), ['unresolvedAliases=2 must be zero'])
})

test('opaque and malformed require calls exit nonzero with clear diagnostics', () => {
  const root = fixture({
    'a.ts': "const name: string = './b.js'\nconst b = require(name)\n",
    'b.ts': 'export const b = require()\n',
    'c.ts': "const first = require('./a.js', './b.js')\n",
    'd.ts': 'import name = require(process.env.MODULE)\nexport { name }\n',
  })
  const report = inspectImports(root)
  assert.deepEqual(report.opaqueRequires, [
    { file: 'src/a.ts', line: 2 },
    { file: 'src/b.ts', line: 1 },
    { file: 'src/c.ts', line: 1 },
    { file: 'src/d.ts', line: 1 },
  ])
  assert.deepEqual(baselineFailures(report, zeroBaseline), ['opaqueRequires=4 must be zero'])
  const result = spawnSync(process.execPath, [checkerPath, '--root', root], {
    encoding: 'utf8',
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /src\/a\.ts:2: require needs one static string/)
  assert.match(result.stderr, /opaqueRequires=4 must be zero/)
})

test('reported parenthesized require and require.call fixture cannot hide either violation', () => {
  const root = fixture({
    'a.ts':
      "const a = { value: (require)('./b.js') as { value:number } }; void require.call(undefined,'@scope/pkg/src/internal.js'); export = a\n",
    'b.ts': "const b = { value: require.call(undefined,'./a.js') as {value:number} }; export = b\n",
  })
  const report = inspectImports(root)
  assert.equal(report.fileCount, 2)
  assert.equal(report.runtimeEdgeCount, 2)
  assert.deepEqual(
    report.cyclicComponents.map((component) => component.files),
    [['src/a.ts', 'src/b.ts']],
  )
  assert.deepEqual(report.packageBoundaryBypasses, [
    { file: 'src/a.ts', line: 1, specifier: '@scope/pkg/src/internal.js' },
  ])
  assert.deepEqual(report.opaqueRequires, [])
})

test('parentheses, assertions, satisfies, and non-null require callees create edges', () => {
  const root = fixture({
    'a.ts': [
      "const a = ((require as (id: string) => { b: number })('./b.js')).b",
      "export const c = (require!('./c.js')) as { c: number }",
      'export { a }',
    ].join('\n'),
    'b.ts': "export const b = (require satisfies (id: string) => { a: unknown })('./a.js').a\n",
    'c.ts': "export const c = (((require))('./a.js')) as { a: unknown }\n",
  })
  const report = inspectImports(root)
  assert.equal(report.runtimeEdgeCount, 4)
  assert.deepEqual(
    report.cyclicComponents.map((component) => component.files),
    [['src/a.ts', 'src/b.ts', 'src/c.ts']],
  )
  assert.deepEqual(report.opaqueRequires, [])
})

test('named and namespace createRequire aliases expose relative cycles', () => {
  const root = fixture({
    'a.ts': [
      "import { createRequire } from 'node:module'",
      'const localRequire = createRequire(import.meta.url)',
      "const a = localRequire('./b.js')",
      'export { a }',
    ].join('\n'),
    'b.ts': [
      "import * as nodeModule from 'node:module'",
      'const localRequire = nodeModule.createRequire(import.meta.url)',
      "const b = localRequire('./a.js')",
      'export { b }',
    ].join('\n'),
    'c.ts': [
      "import { createRequire as makeRequire } from 'module'",
      'const namedRequire = makeRequire(import.meta.url)',
      "export const c = namedRequire('./nested')",
    ].join('\n'),
    'nested/index.ts': [
      "import { createRequire } from 'node:module'",
      'const nestedRequire = createRequire(import.meta.url)',
      "export const value = nestedRequire('../c.js')",
    ].join('\n'),
  })
  const report = inspectImports(root)
  assert.equal(report.runtimeEdgeCount, 4)
  assert.deepEqual(
    report.cyclicComponents.map((component) => component.files),
    [
      ['src/a.ts', 'src/b.ts'],
      ['src/c.ts', 'src/nested/index.ts'],
    ],
  )
  assert.deepEqual(report.opaqueRequires, [])
})

test('createRequire aliases enforce package paths and resolve literal TypeScript targets', () => {
  const root = fixture({
    'a.ts': [
      "import { createRequire } from 'node:module'",
      'const localRequire = createRequire(import.meta.url)',
      "export const internal = localRequire('@scope/package/src/internal.js')",
    ].join('\n'),
    'b.ts': [
      "import * as nodeModule from 'node:module'",
      'const localRequire = nodeModule.createRequire(import.meta.url)',
      "export const missing = localRequire('./missing.js')",
      "export const missingResolution = localRequire.resolve('./also-missing.js')",
    ].join('\n'),
    'c.ts': [
      "import { createRequire as makeRequire } from 'node:module'",
      'const directoryRequire = makeRequire(import.meta.url)',
      "export const c = directoryRequire('./directory')",
    ].join('\n'),
    'directory/index.ts': [
      "import { createRequire } from 'node:module'",
      'const directoryRequire = createRequire(import.meta.url)',
      "export const index = directoryRequire('../c.js')",
    ].join('\n'),
    'd.ts': [
      "import { createRequire } from 'node:module'",
      'const localRequire = createRequire(import.meta.url)',
      "export const d = localRequire('./e.js')",
      "export const resolved = localRequire.resolve('./e.js')",
    ].join('\n'),
    'e.ts': 'export const e = 1\n',
    'f.ts': [
      "import { createRequire } from 'node:module'",
      "export const f = createRequire(import.meta.url)('./e.js')",
      "export const resolved = createRequire(import.meta.url).resolve('./e.js')",
    ].join('\n'),
  })
  const report = inspectImports(root)
  assert.equal(report.runtimeEdgeCount, 4)
  assert.deepEqual(
    report.cyclicComponents.map((component) => component.files),
    [['src/c.ts', 'src/directory/index.ts']],
  )
  assert.deepEqual(report.packageBoundaryBypasses, [
    { file: 'src/a.ts', line: 3, specifier: '@scope/package/src/internal.js' },
  ])
  assert.deepEqual(report.unresolvedAliases, [
    { file: 'src/b.ts', line: 3, specifier: './missing.js' },
    { file: 'src/b.ts', line: 4, specifier: './also-missing.js' },
  ])
  assert.deepEqual(report.opaqueRequires, [])
})

test('require call, apply, and element-access aliases cannot hide cycles', () => {
  const root = fixture({
    'a.ts': [
      "import { createRequire } from 'node:module'",
      'const localRequire = createRequire(import.meta.url)',
      "export const a = localRequire['call'](undefined, './b.js')",
    ].join('\n'),
    'b.ts': [
      "import * as nodeModule from 'node:module'",
      'const namespaceRequire = nodeModule.createRequire(import.meta.url)',
      "export const b = namespaceRequire['apply'](undefined, ['./a.js'])",
    ].join('\n'),
    'c.ts': "export const c = require['call'](undefined, './nested')\n",
    'nested/index.ts': "export const value = require[`apply`](undefined, ['../c.js'])\n",
  })
  const report = inspectImports(root)
  assert.equal(report.runtimeEdgeCount, 4)
  assert.deepEqual(
    report.cyclicComponents.map((component) => component.files),
    [
      ['src/a.ts', 'src/b.ts'],
      ['src/c.ts', 'src/nested/index.ts'],
    ],
  )
  assert.deepEqual(report.opaqueRequires, [])
})

test('unsupported require-like forms and dynamic createRequire calls fail closed', () => {
  const root = fixture({
    'a.ts': [
      "import { createRequire } from 'node:module'",
      'const localRequire = createRequire(import.meta.url)',
      "const name: string = './b.js'",
      'export const a = localRequire.call(undefined, name)',
    ].join('\n'),
    'b.ts': [
      'declare const name: string',
      'export const b = require.apply(undefined, [name])',
    ].join('\n'),
    'c.ts': "export const c = require.apply(undefined, ['./a.js', './b.js'])\n",
    'd.ts': ['declare const name: string', "export const d = require['resolve'](name)"].join('\n'),
    'e.ts': "export const e = require.bind(undefined)('./a.js')\n",
    'f.ts': ['const indirect = require', "export const f = indirect('./a.js')"].join('\n'),
    'g.ts': [
      "import { createRequire } from 'node:module'",
      'const factory = createRequire',
      'export const g = factory(import.meta.url)',
    ].join('\n'),
    'h.ts': [
      "import { createRequire } from 'node:module'",
      'const localRequire = createRequire(process.env.ENTRY)',
      "export const h = localRequire('node:fs')",
    ].join('\n'),
    'i.ts': "export const i = require.apply(undefined, [...['./a.js']])\n",
  })
  const report = inspectImports(root)
  assert.deepEqual(report.opaqueRequires, [
    { file: 'src/a.ts', line: 4 },
    { file: 'src/b.ts', line: 2 },
    { file: 'src/c.ts', line: 1 },
    { file: 'src/d.ts', line: 2 },
    { file: 'src/e.ts', line: 1 },
    { file: 'src/f.ts', line: 1 },
    { file: 'src/g.ts', line: 2 },
    { file: 'src/h.ts', line: 2 },
    { file: 'src/i.ts', line: 1 },
  ])
  assert.deepEqual(baselineFailures(report, zeroBaseline), ['opaqueRequires=9 must be zero'])
  const result = spawnSync(process.execPath, [checkerPath, '--root', root], {
    encoding: 'utf8',
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /opaqueRequires=9 must be zero/)
})

test('shadowed require names, type-only uses, and ordinary nested calls stay external', () => {
  const root = fixture({
    'a.ts': [
      "import { createRequire } from 'node:module'",
      'const localRequire = createRequire(import.meta.url)',
      'type LocalRequire = typeof localRequire',
      'type BareRequire = typeof require',
      "export const runtime = localRequire('@oclif/core')",
      'export function ordinary(',
      '  require: (id: string) => unknown,',
      '  localRequire: (id: string) => unknown,',
      '  createRequire: (id: string) => unknown,',
      ') {',
      '  return [',
      "    require('./missing.js'),",
      "    require('@scope/pkg/src/internal.js'),",
      "    localRequire('./also-missing.js'),",
      "    createRequire('./factory-negative.js'),",
      '  ]',
      '}',
      'export type RequireTypes = [LocalRequire, BareRequire]',
    ].join('\n'),
    'b.ts': [
      "import * as nodeModule from 'node:module'",
      'export function ordinaryNamespace(',
      '  nodeModule: { createRequire: (id: string) => unknown },',
      ') {',
      "  return nodeModule.createRequire('./not-an-internal-import.js')",
      '}',
    ].join('\n'),
    'c.ts': [
      'const require = (id: string) => id',
      "export const ordinary = require('./missing.js')",
    ].join('\n'),
    'd.ts': [
      "import type { createRequire } from 'node:module'",
      'export type Factory = typeof createRequire',
    ].join('\n'),
    'e.ts': [
      'declare const require: (id: string) => unknown',
      "export const runtime = require('node:fs')",
    ].join('\n'),
    'f.ts': 'export function indirect(factory: () => () => unknown) { return factory()() }\n',
    'g.ts': [
      "import { createRequire } from 'node:module'",
      'const localRequire = createRequire(import.meta.url)',
      'export const checks = [typeof require, typeof localRequire, typeof createRequire]',
    ].join('\n'),
  })
  const report = inspectImports(root)
  assert.equal(report.runtimeEdgeCount, 0)
  assert.deepEqual(report.cyclicComponents, [])
  assert.deepEqual(report.packageBoundaryBypasses, [])
  assert.deepEqual(report.opaqueRequires, [])
  assert.deepEqual(report.unresolvedAliases, [])
  assert.deepEqual(baselineFailures(report, zeroBaseline), [])
})

test('catch and block shadowing end before later runtime require calls', () => {
  const root = fixture({
    'a.ts': [
      'export function load() {',
      '  try {',
      '  } catch (require) {',
      "    return require('./ordinary-missing.js')",
      '  }',
      "  return require('./b.js')",
      '}',
    ].join('\n'),
    'b.ts': 'export const b = 1\n',
    'c.ts': [
      "import { createRequire } from 'node:module'",
      'const localRequire = createRequire(import.meta.url)',
      'export function load() {',
      '  {',
      '    const localRequire = (id: string) => id',
      "    localRequire('./another-ordinary-missing.js')",
      '  }',
      "  return localRequire('./d.js')",
      '}',
    ].join('\n'),
    'd.ts': 'export const d = 1\n',
  })
  const report = inspectImports(root)
  assert.equal(report.runtimeEdgeCount, 2)
  assert.deepEqual(report.cyclicComponents, [])
  assert.deepEqual(report.packageBoundaryBypasses, [])
  assert.deepEqual(report.opaqueRequires, [])
  assert.deepEqual(report.unresolvedAliases, [])
  assert.deepEqual(baselineFailures(report, zeroBaseline), [])
})
