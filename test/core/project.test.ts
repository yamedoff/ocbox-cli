import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { changesToSend } from '../../src/project/changes.js'
import { isSecret } from '../../src/project/ignore.js'
import { hashOf, projectRoot, scanProject } from '../../src/project/scan.js'
import { SentFiles } from '../../src/project/sent.js'
import { parseSshAddress } from '../../src/targets/ssh.js'
import { readTar, writeTar } from '../../src/targets/tar.js'
import { parseOptions } from '../../src/verbs/options.js'

const windows = process.platform === 'win32'
let root: string
const write = (path: string, text = path): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}
const names = async (): Promise<readonly string[]> =>
  [...(await scanProject(root, new Map())).files.keys()].toSorted()

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-scan-')))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('what belongs to the project', () => {
  it('keeps secrets here, also when the project asks for them', async () => {
    for (const path of ['.env', '.env.local', 'a/id_ed25519', 'cert.pem', '.aws/config', '.npmrc'])
      write(path)
    write('.env.example')
    write('src/keys.ts')
    write('.ocboxignore', '!.env\n!*.pem\n')
    expect(await names()).toEqual(['.env.example', '.ocboxignore', 'src/keys.ts'])
    expect(isSecret('ID_RSA')).toBe(true)
  })

  it.each([
    '.dev.vars',
    '.dev.vars.production',
    'prod.auto.tfvars',
    'terraform.tfvars.json',
    'terraform.tfstate',
    'terraform.tfstate.backup',
    'terraform.tfstate.1700000000.backup',
    'credentials.json',
    'client_secret_1234.json',
    'service-account.json',
    'serviceAccountKey.json',
  ])('keeps %s here', (name) => expect(isSecret(name)).toBe(true))

  it.each(['.dev.vars.example', 'main.tf', 'terraform.tfvars.example', 'credentials.ts'])(
    'sends %s',
    (name) => expect(isSecret(name)).toBe(false),
  )

  it('leaves out usual build folders only when there is no .gitignore', async () => {
    write('dist/a.js')
    write('node_modules/x/index.js')
    write('vendor/lib.go')
    write('main.go')
    expect(await names()).toEqual(['main.go'])
    write('.gitignore', 'dist/\n')
    expect(await names()).toEqual(['.gitignore', 'main.go', 'vendor/lib.go'])
  })

  it('follows nested .gitignore files, info/exclude and .ocboxignore, in that order', async () => {
    write('.gitignore', '*.log\n/only-root.txt\n')
    write('.git/info/exclude', 'private.txt\n')
    write('.ocboxignore', 'big/\n!important.log\n')
    write('sub/.gitignore', '!keep.log\nlocal.txt\n')
    for (const path of [
      'a.log',
      'important.log',
      'only-root.txt',
      'private.txt',
      'big/file',
      'sub/keep.log',
      'sub/local.txt',
      'sub/only-root.txt',
    ])
      write(path)
    expect(await names()).toEqual([
      '.gitignore',
      '.ocboxignore',
      'important.log',
      'sub/.gitignore',
      'sub/keep.log',
      'sub/only-root.txt',
    ])
  })

  it.skipIf(windows)(
    'sends a link inside the project as a file, and reports the others',
    async () => {
      write('AGENTS.md', 'rules')
      write('folder/a.txt')
      write('.env', 'secret')
      symlinkSync('AGENTS.md', join(root, 'CLAUDE.md'))
      symlinkSync('/etc/hosts', join(root, 'hosts'))
      symlinkSync('folder', join(root, 'linked'))
      symlinkSync('.env', join(root, 'settings.txt'))
      const { files, skipped } = await scanProject(root, new Map())
      expect(files.get('CLAUDE.md')?.hash).toBe(hashOf(Buffer.from('rules')))
      expect(skipped.map(({ path }) => path).toSorted()).toEqual([
        'hosts',
        'linked',
        'settings.txt',
      ])
    },
  )

  it('refuses a home folder or a whole disk', () => {
    expect(() => projectRoot(homedir())).toThrow(/not a project folder/u)
    expect(() => projectRoot('/')).toThrow(/not a project folder/u)
    write('.git/HEAD')
    write('a/b/c')
    expect(projectRoot(join(root, 'a', 'b'))).toBe(root)
  })
})

describe('what changed', () => {
  it('reads only files whose size or time changed, and never trusts a very recent time', async () => {
    write('old.txt', 'one')
    write('new.txt', 'one')
    const past = new Date(Date.now() - 60_000)
    utimesSync(join(root, 'old.txt'), past, past)
    const first = await scanProject(root, new Map())
    expect(first.files.get('new.txt')?.modified).toBe(0)
    const second = await scanProject(root, first.files)
    expect(second.files.get('old.txt')).toBe(first.files.get('old.txt'))
    expect(second.files.get('new.txt')).not.toBe(first.files.get('new.txt'))
    expect(changesToSend(second, first.files)).toEqual({ write: [], remove: [] })
  })

  it('names the version each write and removal replaces', async () => {
    write('a.txt', 'one')
    write('b.txt', 'one')
    const { files } = await scanProject(root, new Map())
    write('a.txt', 'two!')
    write('c.txt', 'new')
    rmSync(join(root, 'b.txt'))
    const one = hashOf(Buffer.from('one'))
    const { write: writes, remove } = changesToSend(await scanProject(root, files), files)
    expect(writes.map(({ path, base }) => [path, base])).toEqual([
      ['a.txt', one],
      ['c.txt', null],
    ])
    expect(remove).toEqual([{ path: 'b.txt', base: one }])
  })

  it.skipIf(windows)('notices a changed executable bit', async () => {
    write('run.sh', 'x')
    const past = new Date(Date.now() - 60_000)
    utimesSync(join(root, 'run.sh'), past, past)
    const { files } = await scanProject(root, new Map())
    chmodSync(join(root, 'run.sh'), 0o755)
    expect(changesToSend(await scanProject(root, files), files).write).toMatchObject([
      { path: 'run.sh', executable: true },
    ])
  })
})

it('remembers what each machine got, and keeps two savers apart', () => {
  const file = { hash: 'a'.repeat(64), executable: true, size: 1, modified: 2 }
  const one = new SentFiles(root, '/project', 'ssh:a')
  const two = new SentFiles(root, '/project', 'ssh:a')
  one.save(new Map([['a', file]]), [])
  two.save(new Map([['__proto__', file]]), [])
  expect(new SentFiles(root, '/project', 'ssh:a').files).toEqual(
    new Map([
      ['a', file],
      ['__proto__', file],
    ]),
  )
  one.save(new Map(), ['a'])
  expect([...new SentFiles(root, '/project', 'ssh:a').files.keys()]).toEqual(['__proto__'])
  expect(new SentFiles(root, '/project', 'ssh:b').files.size).toBe(0)
})

it('reads back the archive it writes, with long names', () => {
  const files = [
    { path: 'a', content: Buffer.from('one') },
    { path: `${'é'.repeat(80)}/b`, content: Buffer.alloc(512, 1) },
    { path: 'empty', content: Buffer.alloc(0) },
  ]
  const back = readTar(Buffer.concat([...writeTar(files.slice(0, 1)), ...writeTar(files.slice(1))]))
  expect([...back]).toEqual(files.map(({ path, content }) => [path, content]))
  expect(() => readTar(Buffer.concat([...writeTar(files)]).subarray(0, 700))).toThrow(/damaged/u)
})

describe('ssh addresses', () => {
  it.each([
    ['box', 'box', undefined],
    ['me@host', 'me@host', undefined],
    ['me@host:/srv/app', 'me@host', '/srv/app'],
    ['me@host:app', 'me@host', '~/app'],
    ['me@[::1]:~/app', 'me@::1', '~/app'],
    ['//me@host:2222/srv/my%20app', 'ssh://me@host:2222', '/srv/my app'],
    ['//host/~/app', 'ssh://host', '~/app'],
  ])('%s', (address, destination, folder) => {
    expect(parseSshAddress(address)).toEqual({ destination, folder })
  })

  it.each(['-oProxyCommand=x', 'me@-x', 'a b', '//me:secret@host', '', '//-x'])(
    'refuses %j',
    (address) => {
      expect(() => parseSshAddress(address)).toThrow()
    },
  )
})

it('reads options only in front of the command', () => {
  const names = { values: ['on'], switches: ['force'] }
  expect(parseOptions(['--on', 'ssh:a', '--force', 'npm', 'test', '--on'], names)).toEqual({
    values: { on: 'ssh:a' },
    switches: new Set(['force']),
    rest: ['npm', 'test', '--on'],
  })
  expect(parseOptions(['--on=x', '--', '--force'], names).rest).toEqual(['--force'])
  expect(() => parseOptions(['--nope'], names)).toThrow('Unknown option --nope')
  expect(() => parseOptions(['--on'], names)).toThrow('--on needs a value')
})
