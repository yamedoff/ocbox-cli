import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { inspectSourceHygiene } from './check-source-hygiene.mjs'

const roots = []
const checker = fileURLToPath(new URL('./check-source-hygiene.mjs', import.meta.url))
const narrationPaths = [
  'test/platform/shell-quote.test.ts',
  'test/release/install-boundary.test.ts',
  'test/security/redaction-field-path.test.ts',
  'test/sync/push-files-boundary.test.ts',
  'test/sync/size-units.test.ts',
]
const mega = ['Mega', 'Fix'].join(' ')
const finding = ['finding', '#24'].join(' ')
const wave = ['Wave', '4A-2'].join(' ')

function emptyRoot() {
  const root = mkdtempSync(join(tmpdir(), 'ocbox-source-hygiene-'))
  roots.push(root)
  return root
}

function write(root, file, text) {
  const path = join(root, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function fixture(files) {
  const root = emptyRoot()
  const defaults = Object.fromEntries([
    ['src/agents/minimal.ts', 'export const input: unknown = null'],
    ...narrationPaths.map((file) => [file, '']),
  ])
  for (const [file, text] of Object.entries({ ...defaults, ...files })) write(root, file, text)
  return root
}

function cli(args, options = {}) {
  return spawnSync(process.execPath, [checker, ...args], { encoding: 'utf8', ...options })
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})

test('accepts narrowed inputs and classified failures', () => {
  const root = fixture({
    'src/agents/example.ts': `
      type Document = { [key: string]: unknown }
      const parsed: unknown = JSON.parse('{}')
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const document = parsed as Document
        void document
      }
      try { JSON.parse('{') } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
      }
    `,
  })
  assert.deepEqual(inspectSourceHygiene(root), [])
})

const mutations = [
  ['broad-record', 'src/agents/example.ts', 'const value = input as Record<string, unknown>'],
  ['double-assertion', 'src/agents/example.ts', 'const value = (input as unknown) as string'],
  ['double-assertion', 'src/agents/example.ts', 'const value = (<unknown>input) as string'],
  ['double-assertion', 'src/agents/example.ts', 'const value = (input as (unknown)) as string'],
  ['empty-catch', 'src/agents/example.ts', "try { JSON.parse('{') } catch {}"],
  [
    'ticket-narration',
    'test/security/redaction-field-path.test.ts',
    `/** ${mega} 1C-2, ${finding}. */`,
  ],
  ['ticket-narration', 'src/agents/example.ts', `// ${wave} cleanup\nexport const ok = true`],
]

for (const [rule, file, source] of mutations) {
  test(`rejects mutated ${rule} source`, () => {
    const root = fixture({ [file]: source })
    assert(inspectSourceHygiene(root).some((violation) => violation.rule === rule))
  })
}

test('does not scan excluded adapters or match narration in string literals', () => {
  const root = fixture({
    'src/agents/codex/legacy.ts': 'const value = input as unknown as string',
    'src/providers/ocbox/example.ts': 'const value = input as Record<string, unknown>',
    'src/agents/example.ts': `const title = ${JSON.stringify(`${mega} 1C-2, ${finding}`)}`,
  })
  assert.deepEqual(inspectSourceHygiene(root), [])
})

test('the lint command exits nonzero and locates an injected mutation', () => {
  const root = fixture({
    'src/agents/example.ts': 'const value = input as unknown as string',
  })
  const result = cli(['--root', root])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /src\/agents\/example\.ts:1: double-assertion/)
})

test('an empty root fails closed', () => {
  const root = emptyRoot()
  assert.throws(() => inspectSourceHygiene(root), /ENOENT/)
  const result = cli(['--root', root])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Source hygiene failed/)
})

test('a nonexistent root fails closed', () => {
  const root = join(emptyRoot(), 'missing')
  assert.throws(() => inspectSourceHygiene(root), /ENOENT/)
  const result = cli(['--root', root])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Source hygiene failed/)
})

test('an unreadable root fails closed', { skip: process.platform === 'win32' }, () => {
  const root = emptyRoot()
  chmodSync(root, 0)
  try {
    const options = process.getuid?.() === 0 ? { uid: 65534, gid: 65534 } : {}
    const result = cli(['--root', root], options)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Source hygiene failed: EACCES/)
  } finally {
    chmodSync(root, 0o700)
  }
})

test('a source root without TypeScript files fails closed', () => {
  const root = emptyRoot()
  mkdirSync(join(root, 'src'))
  assert.throws(() => inspectSourceHygiene(root), /expected TypeScript source files/)
})

test('a non-directory source root fails closed', () => {
  const root = emptyRoot()
  write(root, 'src', 'not a directory')
  assert.throws(() => inspectSourceHygiene(root), /expected a readable directory/)
})

test('a missing configured test file fails closed', () => {
  const root = fixture({})
  rmSync(join(root, narrationPaths[0]))
  assert.throws(() => inspectSourceHygiene(root), /ENOENT/)
})

test('invalid TypeScript syntax fails closed instead of returning no findings', () => {
  const root = fixture({ 'src/agents/broken.ts': 'const =' })
  assert.throws(() => inspectSourceHygiene(root), /TypeScript parse failed/)
  assert.equal(cli(['--root', root]).status, 1)
})

test('a missing root argument value fails closed', () => {
  const result = cli(['--root'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Usage:/)
})

test('an unknown argument fails closed', () => {
  const result = cli(['--unknown'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Usage:/)
})
