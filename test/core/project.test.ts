import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { changesToSend } from '../../src/project/changes.js'
import { isSecret } from '../../src/project/ignore.js'
import { pullFromMachine } from '../../src/project/pull.js'
import { runOnMachine } from '../../src/project/run.js'
import { hashOf, projectRoot, scanProject } from '../../src/project/scan.js'
import { SentFiles } from '../../src/project/sent.js'
import { type Machine, type MachineFile, TargetError } from '../../src/targets/contract.js'
import { parseSshAddress } from '../../src/targets/ssh.js'
import { readTar, writeTar } from '../../src/targets/tar.js'
import { parseOptions } from '../../src/verbs/options.js'
import { refused } from '../../src/verbs/project.js'

const windows = process.platform === 'win32'
const opened = vi.hoisted(() => ({}) as Record<string, number>)
const reads = vi.hoisted(() => ({ active: 0, most: 0 }))
const countOpen = (path: unknown): void => {
  const name = String(path)
  const base = name.slice(name.lastIndexOf('/') + 1)
  opened[base] = (opened[base] ?? 0) + 1
}
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      countOpen(args[0])
      reads.active += 1
      reads.most = Math.max(reads.most, reads.active)
      const done = () => {
        reads.active -= 1
      }
      return actual.readFile(...args).then(
        (bytes) => {
          done()
          return bytes
        },
        (error: unknown) => {
          done()
          throw error
        },
      )
    },
  }
})
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    createReadStream: (...args: Parameters<typeof actual.createReadStream>) => {
      countOpen(args[0])
      return actual.createReadStream(...args)
    },
  }
})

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

describe('after a push without an answer', () => {
  let there: Map<string, string>
  /** What becomes of each push that is not refused. */
  let answers: ('arrived' | 'lost' | 'killed' | 'slow' | 'ok')[]
  let slow: Promise<void>
  let state: string
  beforeEach(() => {
    there = new Map()
    answers = []
    state = join(root, '..', `${basename(root)}-state`)
  })
  afterEach(() => rmSync(state, { recursive: true, force: true }))
  const now = (path: string) => {
    const text = there.get(path)
    return text === undefined ? null : hashOf(Buffer.from(text))
  }
  const here = (path: string) =>
    existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : undefined
  const remove = (path: string) => rmSync(join(root, path), { force: true })
  const machine = {
    id: 'box:1',
    run: async ({ changes: { write: files, remove }, applied }) => {
      const paths = [
        ...files.filter(
          ({ path, base, hash }) => base !== 'any' && ![base, hash].includes(now(path)),
        ),
        ...remove.filter(({ path, base }) => there.has(path) && ![now(path), 'any'].includes(base)),
      ].map(({ path }) => path)
      if (paths.length > 0) return { kind: 'refused', paths }
      const answer = answers.shift() ?? 'ok'
      if (answer === 'lost') throw new TargetError('no answer')
      // What is on the disk now is all that a killed ocbox leaves.
      if (answer === 'killed') cpSync(state, `${state}-left`, { recursive: true })
      for (const { path, read } of files) there.set(path, (await read()).toString())
      for (const { path } of remove) there.delete(path)
      if (answer === 'arrived') throw new TargetError('no answer')
      if (answer === 'slow') await slow
      applied()
      if (answer !== 'killed') return { kind: 'finished', exitCode: 0 }
      rmSync(state, { recursive: true })
      renameSync(`${state}-left`, state)
      throw new TargetError('no answer')
    },
    read: async (choose: (files: readonly MachineFile[]) => readonly string[]) => {
      const all = [...there.keys()].map((path) => ({
        path,
        hash: now(path) as string,
        executable: false,
      }))
      return new Map(choose(all).map((path) => [path, Buffer.from(there.get(path) as string)]))
    },
  } as Pick<Machine, 'id' | 'run' | 'read'> as Machine
  const pull = (replace = false) =>
    pullFromMachine({ root, machine, state, replace, signal: new AbortController().signal })
  const go = (replace = false) =>
    runOnMachine({
      root,
      machine,
      state,
      command: 'x',
      folder: '',
      replace,
      signal: new AbortController().signal,
      stdout: () => {},
      stderr: () => {},
    })
  const start = async () => {
    for (const path of ['same', 'edited', 'deleted', 'later', 'back']) write(path, 'one')
    await go()
    for (const path of ['same', 'edited', 'later', 'back', 'new', 'dropped']) write(path, 'two')
    rmSync(join(root, 'deleted'))
  }

  it.each([
    [['arrived']],
    [['lost']],
    [['arrived', 'lost', 'lost']],
    [['lost', 'arrived']],
  ] as const)('finds out what the machine has: %j', async (faults) => {
    await start()
    answers = [...faults]
    for (const fault of faults) {
      if (answers[0] !== fault) continue
      await expect(go()).rejects.toThrow('no answer')
      write('edited', `after ${answers.length}`)
    }
    // Back as it was, gone again, and made anew.
    write('back', 'one')
    for (const path of ['later', 'dropped']) rmSync(join(root, path))
    write('deleted', 'three')
    answers = []
    expect(await go()).toEqual({ kind: 'finished', exitCode: 0 })
    const { files } = await scanProject(root, new Map())
    expect([...there.keys()].toSorted()).toEqual([...files.keys()].toSorted())
    for (const [path, { hash }] of files) expect(now(path), path).toBe(hash)
    const saved = new SentFiles(state, root, 'box:1')
    expect(saved.unclear).toEqual([])
    expect([...saved.files.keys()].toSorted()).toEqual([...files.keys()].toSorted())
  })

  it.each(['arrived', 'lost'] as const)('names only a real edit there: %s', async (fault) => {
    await start()
    answers = [fault]
    await expect(go()).rejects.toThrow('no answer')
    there.set('edited', 'mine')
    write('later', 'three')
    write('edited', 'three')
    expect(await go()).toEqual({ kind: 'refused', paths: ['edited'] })
    expect(there.get('edited')).toBe('mine')
  })

  const unanswered = async (answer: 'arrived' | 'lost' | 'killed') => {
    answers = [answer]
    await expect(go()).rejects.toThrow('no answer')
    expect(answers).toEqual([])
  }
  const finished = { kind: 'finished', exitCode: 0 }

  it.each(['arrived', 'lost', 'killed'] as const)('sends an undo: %s', async (fault) => {
    write('a', 'one')
    await go()
    write('a', 'two')
    await unanswered(fault)
    write('a', 'one')
    expect(await go()).toEqual(finished)
    expect(there.get('a')).toBe('one')
  })

  it.each(['arrived', 'killed'] as const)(
    'sends a file deleted then and restored later: %s',
    async (fault) => {
      write('gone', 'one')
      write('a', 'one')
      await go()
      remove('gone')
      write('a', 'two')
      await unanswered(fault)
      write('a', 'three')
      expect(await go()).toEqual(finished)
      write('gone', 'one')
      expect(await go()).toEqual(finished)
      expect(there.get('gone')).toBe('one')
    },
  )

  it('knows a file is gone after two such pushes', async () => {
    write('gone', 'one')
    write('a', 'one')
    await go()
    remove('gone')
    write('a', 'two')
    await unanswered('arrived')
    write('a', 'three')
    await unanswered('arrived')
    write('gone', 'new')
    write('a', 'four')
    expect(await go()).toEqual(finished)
    expect(Object.fromEntries(there)).toEqual({ gone: 'new', a: 'four' })
  })

  describe('with another run at the same time', () => {
    let answer: () => void
    beforeEach(async () => {
      write('a', 'one')
      write('b', 'one')
      await go()
      slow = new Promise((resolve) => {
        answer = resolve
      })
      answers = ['slow']
    })
    const sent = () => vi.waitFor(() => expect(answers).toEqual([]))

    it('keeps a doubt that the slower run never saw', async () => {
      write('b', 'two')
      const other = go()
      await sent()
      write('a', 'two')
      await unanswered('arrived')
      answer()
      await other
      write('a', 'one')
      expect(await go()).toEqual(finished)
      expect(there.get('a')).toBe('one')
    })

    it.each(['two', 'three'])('finds out which came last: %s', async (text) => {
      write('a', 'two')
      const other = go()
      await sent()
      write('a', text)
      expect(await go()).toEqual(finished)
      answer()
      await other
      expect(new SentFiles(state, root, 'box:1').unclear).toHaveLength(text === 'two' ? 0 : 1)
      write('a', 'one')
      expect(await go()).toEqual(finished)
      expect(there.get('a')).toBe('one')
      expect(new SentFiles(state, root, 'box:1').unclear).toEqual([])
    })

    it('does not take back what the faster run sent', async () => {
      write('b', 'two')
      const other = go()
      await sent()
      // As if this one had started before the other wrote down its push.
      const record = new SentFiles(state, root, 'box:1')
      const { files } = await scanProject(root, new Map())
      const a = { hash: hashOf(Buffer.from('two')), executable: false, size: 3, modified: 0 }
      record.unclear = []
      record.answered(record.doubt(new Map([['a', a.hash]])), new Map([...files, ['a', a]]))
      answer()
      await other
      expect(new SentFiles(state, root, 'box:1').files.get('a')?.hash).toBe(a.hash)
    })
  })

  it('still knows after many runs that were refused or had no answer', async () => {
    write('a', 'one')
    write('b', 'one')
    await go()
    write('a', 'two')
    await unanswered('arrived')
    for (let at = 0; at < 20; at += 1) {
      write('a', `lost ${Math.min(at, 6)}`)
      await unanswered('lost')
    }
    there.set('b', 'mine')
    for (let at = 0; at < 12; at += 1) {
      write('b', `${at}`)
      expect(await go()).toEqual({ kind: 'refused', paths: ['b'] })
    }
    write('a', 'one')
    there.set('b', 'one')
    expect(await go()).toEqual(finished)
    expect(Object.fromEntries(there)).toEqual({ a: 'one', b: '11' })
  })

  it('refuses rather than guess once there were too many', async () => {
    write('a', 'one')
    await go()
    write('a', 'arrived')
    await unanswered('arrived')
    for (let at = 0; at < 12; at += 1) {
      write('a', `${at}`)
      answers = ['lost']
      await go().catch(() => undefined)
    }
    answers = []
    write('a', 'one')
    expect(await go()).toEqual({ kind: 'refused', paths: ['a'] })
    expect(await go(true)).toEqual(finished)
    expect(there.get('a')).toBe('one')
  })

  describe('pull', () => {
    beforeEach(async () => {
      write('a', 'one')
      write('b', 'one')
      write('gone', 'one')
      await go()
      write('a', 'two')
      write('b', 'two')
      remove('gone')
      await unanswered('killed')
    })

    it.each([false, true])(
      'takes nothing back that was sent from here, force: %s',
      async (force) => {
        write('a', 'one')
        write('b', 'three')
        write('gone', 'one')
        expect(await pull(force)).toEqual({ written: [], removed: [], conflicts: [], skipped: [] })
        expect([here('a'), here('b'), here('gone')]).toEqual(['one', 'three', 'one'])
        expect(await go()).toEqual(finished)
        expect(Object.fromEntries(there)).toEqual({ a: 'one', b: 'three', gone: 'one' })
      },
    )

    it('brings a real edit, and the next run goes on from it', async () => {
      there.set('a', 'mine')
      for (const text of ['one', 'two']) {
        write('a', text)
        expect(await pull()).toMatchObject({ written: [], conflicts: ['a'] })
      }
      // What is still in doubt about `b` says nothing about `a` any more.
      write('b', 'three')
      expect(await pull(true)).toMatchObject({ written: ['a'], conflicts: [] })
      expect(here('a')).toBe('mine')
      write('a', 'four')
      expect(await go()).toEqual(finished)
      expect(Object.fromEntries(there)).toEqual({ a: 'four', b: 'three' })
    })
  })

  it('never keeps an old file, loses an edit or refuses without one: random steps', async () => {
    const paths = ['a', 'b', 'c', 'd']
    for (let round = 1; round <= 60; round += 1) {
      let seed = round * 7919
      const random = (below: number) => {
        seed = (seed * 48271) % 2147483647
        return seed % below
      }
      const one = <Item>(items: readonly Item[]) => items[random(items.length)] as Item
      there.clear()
      rmSync(state, { recursive: true, force: true })
      for (const path of paths) write(path, 'v0')
      const edits = new Map<string, string>()
      const trail: string[] = []
      answers = []
      await go()
      for (let step = 1; step <= 14; step += 1) {
        for (let more = random(3); more >= 0; more -= 1) {
          const path = one(paths)
          const text = one([undefined, 'v0', `v${step}.${more}`])
          if (text === undefined) remove(path)
          else write(path, text)
          trail.push(`${path}=${text}`)
        }
        if (round % 2 === 0 && random(6) === 0) {
          const path = one(paths)
          edits.set(path, `mine${step}`)
          there.set(path, `mine${step}`)
          trail.push(`there ${path}=mine${step}`)
        }
        answers = [one(['arrived', 'lost', 'killed', 'ok', 'ok'] as const)]
        trail.push(`${answers[0]}`)
        const result = await go().catch(() => undefined)
        const about = `round ${round}: ${trail.join(', ')}`
        for (const [path, text] of edits) expect(there.get(path), about).toBe(text)
        if (result?.kind === 'refused') {
          expect(
            result.paths.some((path) => edits.has(path)),
            about,
          ).toBe(true)
          answers = []
          expect(await go(true)).toEqual(finished)
          // An edit of a file that did not change here stays also then.
          for (const [path, text] of edits) if (there.get(path) !== text) edits.delete(path)
        }
        if (result === undefined) continue
        for (const path of paths)
          if (!edits.has(path)) expect(there.get(path), about).toBe(here(path))
      }
    }
  })
})

it('says what to do about other versions on the machine', () => {
  const said = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  try {
    expect(refused(['a.txt', 'b.txt'])).toBe(125)
    expect(said.mock.calls.join('')).toBe(
      `ocbox: the command did not run. The machine has other versions of these files than ocbox last sent:
  a.txt
  b.txt
Nothing was replaced. If you did not change them there, \`ocbox run --force …\` sends yours.
To see the machine's version first, use \`ocbox ssh\`. \`ocbox pull --force\` would replace yours.
`,
    )
  } finally {
    said.mockRestore()
  }
})

it('goes on when files are deleted while the project is read', async () => {
  // More than are opened at once, so the last ones are gone before their turn.
  for (let at = 0; at < 200; at += 1) write(`f${at}`)
  const scan = scanProject(root, new Map())
  for (let at = 0; at < 200; at += 1) rmSync(join(root, `f${at}`))
  expect((await scan).files.size).toBeLessThan(200)
})

describe('files that are not kept in memory', () => {
  const MiB = 1024 * 1024
  /** The sum of all bytes the scan kept for its files. */
  const kept = (files: ReadonlyMap<string, { content?: Buffer }>): number =>
    [...files.values()].reduce((sum, file) => sum + (file.content?.length ?? 0), 0)

  it('keeps at most 8 MiB of small files, and sends them all with the right bytes', async () => {
    // 8.5 MiB of 1 KiB files, written in name order so the scan finds them that way.
    const count = 8_704
    for (let at = 0; at < count; at += 1) {
      const name = `f${String(at).padStart(5, '0')}`
      write(name, `${name}:${'x'.repeat(1000 - name.length - 1)}`)
    }
    const scan = await scanProject(root, new Map())
    expect(scan.files.size).toBe(count)
    expect(kept(scan.files)).toBeLessThanOrEqual(8 * MiB)
    expect(kept(scan.files)).toBeGreaterThan(7 * MiB)
    const { write: writes } = changesToSend(scan, new Map())
    expect(writes).toHaveLength(count)
    let streamed = 0
    let small = 0
    for (const file of writes) {
      if (scan.files.get(file.path)?.content === undefined) streamed += 1
      else small += 1
      const bytes = await file.read()
      expect(bytes.toString(), file.path).toBe(
        `${file.path}:${'x'.repeat(1000 - file.path.length - 1)}`,
      )
      expect(hashOf(bytes), file.path).toBe(file.hash)
      expect(bytes.length, file.path).toBe(file.size)
    }
    expect(small).toBeGreaterThan(0)
    expect(streamed).toBeGreaterThan(0)
  })

  it('does not keep a 20 MiB file, lets go of its bytes, and reads the first two bytes for executable', async () => {
    const content = Buffer.alloc(20 * MiB, 0x61)
    content[0] = 0x23
    content[1] = 0x21
    writeFileSync(join(root, 'big'), content)
    const platform = vi.spyOn(process, 'platform', 'get')
    try {
      // On another computer there is no executable bit, so the first two bytes say.
      platform.mockReturnValue('win32')
      const scan = await scanProject(root, new Map())
      const file = scan.files.get('big')
      expect(file).toBeDefined()
      expect(file?.content).toBeUndefined()
      expect(file?.size).toBe(20 * MiB)
      expect(file?.hash).toBe(hashOf(content))
      expect(file?.executable).toBe(true)
      expect((await scan.read('big')).equals(content)).toBe(true)
    } finally {
      platform.mockRestore()
    }
  })

  it('reads files up to 1 MiB more than 8 at a time, also when their bytes are not kept', async () => {
    const count = 300
    const size = 64 * 1024
    const block = Buffer.alloc(size, 0x63)
    for (let at = 0; at < count; at += 1)
      writeFileSync(join(root, `f${String(at).padStart(3, '0')}`), block)
    // 300 x 64 KiB is 18.75 MiB: most files do not fit in the 8 MiB kept in memory.
    reads.active = 0
    reads.most = 0
    const scan = await scanProject(root, new Map())
    expect(scan.files.size).toBe(count)
    expect(reads.most).toBeGreaterThan(8)
    expect([...scan.files.values()].some((file) => file.content === undefined)).toBe(true)
  })

  it('fails with a TargetError when a file changes or disappears before it is read', async () => {
    const content = Buffer.alloc(2 * MiB, 0x62)
    writeFileSync(join(root, 'gone'), content)
    writeFileSync(join(root, 'changed'), content)
    const scan = await scanProject(root, new Map())
    const changes = changesToSend(scan, new Map())
    writeFileSync(join(root, 'changed'), Buffer.concat([content, Buffer.from('!')]))
    rmSync(join(root, 'gone'))
    const said = async (path: string) =>
      changes.write
        .find((file) => file.path === path)
        ?.read()
        .catch((error: unknown) => error)
    for (const path of ['changed', 'gone']) {
      const error = await said(path)
      expect(error).toBeInstanceOf(TargetError)
      expect((error as Error).message).toBe(
        `${path} changed while it was being sent. Run it again.`,
      )
    }
  })

  it('opens each unchanged file zero times and the changed one once for an ordinary edit', async () => {
    for (const path of ['a.txt', 'b.txt', 'c.txt']) write(path, 'one')
    const past = new Date(Date.now() - 60_000)
    for (const path of ['a.txt', 'b.txt', 'c.txt']) utimesSync(join(root, path), past, past)
    const first = await scanProject(root, new Map())
    write('b.txt', 'two')
    const edited = new Date(Date.now() - 30_000)
    utimesSync(join(root, 'b.txt'), edited, edited)
    for (const name of Object.keys(opened)) delete opened[name]
    const second = await scanProject(root, first.files)
    expect(opened['a.txt'] ?? 0).toBe(0)
    expect(opened['c.txt'] ?? 0).toBe(0)
    expect(opened['b.txt']).toBe(1)
    const changed = changesToSend(second, first.files).write
    expect(changed.map(({ path }) => path)).toEqual(['b.txt'])
    expect((await changed[0]?.read())?.toString()).toBe('two')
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

describe('the record of a push without an answer', () => {
  const hash = (letter: string) => letter.repeat(64)
  const file = { hash: hash('a'), executable: false, size: 1, modified: 2 }
  const open = () => new SentFiles(root, '/project', 'ssh:a')
  const saved = () => {
    const [name = '', ...others] = readdirSync(root)
    expect(others).toEqual([])
    return join(root, name)
  }

  it('makes an older ocbox, which knows no doubts, ask instead of skip', () => {
    open().save(new Map(['same', 'a', 'gone'].map((path) => [path, file] as const)), [])
    open().doubt(
      new Map([
        ['a', hash('b')],
        ['gone', null],
        ['new', hash('b')],
      ]),
    )
    const { files } = JSON.parse(readFileSync(saved(), 'utf8'))
    expect(files.same[0]).toBe(file.hash)
    // No file has this hash or size, so it reads each of them, and the machine refuses the base.
    for (const path of ['a', 'gone', 'new']) expect(files[path]).toEqual([hash('0'), 0, -1, 0])
    expect(open().files).toEqual(
      new Map(['same', 'a', 'gone'].map((path) => [path, file] as const)),
    )
  })

  it('reads the record of an older ocbox, also one that dropped the doubts', () => {
    open().doubt(new Map([['a', hash('b')]]))
    const record = JSON.parse(readFileSync(saved(), 'utf8'))
    const { unclear: _, ...older } = record
    older.files.b = [hash('c'), 1, 3, 4]
    writeFileSync(saved(), JSON.stringify(older))
    expect(open().unclear).toEqual([])
    expect(open().files.get('b')).toEqual({
      hash: hash('c'),
      executable: true,
      size: 3,
      modified: 4,
    })
    // Not known to be missing there, so an undo is not taken for done.
    expect(open().files.get('a')?.hash).toBe(hash('0'))
  })

  it('replaces the record in one step', () => {
    open().save(new Map([['a', file]]), [])
    const before = readFileSync(saved(), 'utf8')
    linkSync(saved(), join(root, 'held'))
    open().doubt(new Map([['a', hash('b')]]))
    expect(readFileSync(join(root, 'held'), 'utf8')).toBe(before)
  })

  it('stops when the record is there but cannot be read', () => {
    open().save(new Map([['a', file]]), [])
    const path = saved()
    rmSync(path)
    mkdirSync(path)
    expect(open).toThrow(/EISDIR|EPERM|EACCES/u)
  })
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
