import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { canHold, pullFromMachine } from '../../src/project/pull.js'
import { type RunOptions, type RunResult, runOnMachine } from '../../src/project/run.js'
import { hashOf } from '../../src/project/scan.js'
import type { Machine } from '../../src/targets/contract.js'
import { ShellMachine } from '../../src/targets/shell-machine.js'

const windows = process.platform === 'win32'
const works = (program: string, args: readonly string[]): boolean =>
  spawnSync(program, [...args, 'tar --version || true'], { stdio: 'ignore' }).status === 0
/** The same programs under every shell this computer has; machines differ in theirs. */
const shells = (
  [
    ['sh', ['-c']],
    ['bash', ['-c']],
    ['dash', ['-c']],
    ['busybox', ['sh', '-c']],
  ] as const
).filter(([program, args]) => works(program, args))

let base: string
let root: string
let there: string

const write = (folder: string, path: string, text: string | Buffer): void => {
  mkdirSync(dirname(join(folder, path)), { recursive: true })
  writeFileSync(join(folder, path), text)
}
const read = (path: string): string => readFileSync(join(there, path), 'utf8')

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-core-')))
  root = join(base, 'project')
  there = join(base, 'machine', 'my work')
  mkdirSync(root)
  mkdirSync(dirname(there))
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

it('has a shell to test with', () => expect(shells.length).toBeGreaterThan(0))

describe.each(shells)('a machine with %s', (program, args) => {
  const machine = (): ShellMachine =>
    new ShellMachine({
      id: 'here',
      label: 'this machine',
      folder: there.replaceAll('\\', '/'),
      start: (line) => ({ program, args: [...args, line], detached: !windows }),
    })
  const run = async (
    command: string,
    options: Partial<RunOptions> = {},
  ): Promise<{ result: RunResult; out: string; err: string; sent: number; removed: number }> => {
    let out = ''
    let err = ''
    let sent = 0
    let removed = 0
    const result = await runOnMachine({
      root,
      machine: machine(),
      state: join(base, 'state'),
      command,
      folder: '',
      replace: false,
      signal: new AbortController().signal,
      stdout: (chunk) => {
        out += Buffer.from(chunk).toString()
      },
      stderr: (chunk) => {
        err += Buffer.from(chunk).toString()
      },
      sent: (count) => {
        sent = count.written
        removed = count.removed
      },
      ...options,
    })
    return { result, out, err, sent, removed }
  }

  it('sends the project, then only what changed, and returns output and exit code', async () => {
    write(root, 'a.txt', 'one\n')
    write(root, 'deep/er/b c.txt', 'two\n')
    write(root, `${'long/'.repeat(30)}é.txt`, 'three\n')
    const first = await run(
      `cat a.txt "deep/er/b c.txt" ${'long/'.repeat(30)}*; echo no >&2; exit 7`,
    )
    expect(first).toMatchObject({
      result: { kind: 'finished', exitCode: 7 },
      out: 'one\ntwo\nthree\n',
      sent: 3,
    })
    expect(first.err).toContain('no\n')

    expect(await run('cat a.txt')).toMatchObject({ out: 'one\n', sent: 0 })
    write(root, 'a.txt', 'changed\n')
    rmSync(join(root, 'deep'), { recursive: true })
    const third = await run(`cat a.txt; ls deep/er; printf '%s' 'it'"'"'s \\ "$((1+1))"'`)
    expect(third).toMatchObject({ out: `changed\nit's \\ "$((1+1))"`, sent: 1, removed: 1 })
  })

  it('refuses when a file changed there too, and writes nothing', async () => {
    write(root, 'a.txt', 'one')
    write(root, 'b.txt', 'one')
    await run('true')
    writeFileSync(join(there, 'a.txt'), 'theirs')
    write(root, 'a.txt', 'mine')
    write(root, 'b.txt', 'mine')
    expect(await run('echo ran')).toMatchObject({
      result: { kind: 'refused', paths: ['a.txt'] },
      out: '',
    })
    expect([read('a.txt'), read('b.txt')]).toEqual(['theirs', 'one'])
    expect((await run('echo ran', { replace: true })).out).toBe('ran\n')
    expect([read('a.txt'), read('b.txt')]).toEqual(['mine', 'mine'])
  })

  it('refuses to remove a file that changed there, or replace one deleted there', async () => {
    write(root, 'a.txt', 'one')
    write(root, 'b.txt', 'one')
    await run('true')
    writeFileSync(join(there, 'a.txt'), 'theirs')
    rmSync(join(there, 'b.txt'))
    rmSync(join(root, 'a.txt'))
    write(root, 'b.txt', 'mine')
    expect((await run('true')).result).toEqual({ kind: 'refused', paths: ['a.txt', 'b.txt'] })
  })

  it('accepts a file that is already the same there', async () => {
    write(there, 'a.txt', 'same')
    write(root, 'a.txt', 'same')
    expect((await run('cat a.txt')).out).toBe('same')
  })

  it('sends everything again when the folder is gone', async () => {
    write(root, 'a.txt', 'one')
    await run('true')
    rmSync(there, { recursive: true })
    expect(await run('cat a.txt')).toMatchObject({ out: 'one', sent: 1 })
  })

  it('runs in a folder of the project', async () => {
    write(root, 'sub/a.txt', 'one')
    expect((await run('cat a.txt', { folder: 'sub' })).out).toBe('one')
  })

  it('carries bytes as they are, and the executable bit', async () => {
    const bytes = Buffer.from(Array.from({ length: 70_000 }, (_, at) => (at * 7) % 256))
    write(root, 'bytes.bin', bytes)
    write(root, 'tool.sh', '#!/bin/sh\necho tool\n')
    if (!windows) chmodSync(join(root, 'tool.sh'), 0o755)
    const chunks: Uint8Array[] = []
    await run('./tool.sh >/dev/null && cat bytes.bin', {
      stdout: (chunk) => void chunks.push(chunk),
    })
    expect(Buffer.concat(chunks).equals(bytes)).toBe(true)
  })

  it.skipIf(windows)('does not write through a link on the machine', async () => {
    write(base, 'outside/a.txt', 'keep')
    mkdirSync(there)
    symlinkSync(join(base, 'outside'), join(there, 'sub'))
    symlinkSync(join(base, 'outside/a.txt'), join(there, 'a.txt'))
    write(root, 'sub/a.txt', 'mine')
    write(root, 'a.txt', 'mine')
    expect((await run('true', { replace: true })).result).toEqual({
      kind: 'refused',
      paths: ['a.txt', 'sub'],
    })
    expect(readFileSync(join(base, 'outside/a.txt'), 'utf8')).toBe('keep')
  })

  it('stops the command when the caller stops', async () => {
    write(root, 'a.txt', 'one')
    const stop = new AbortController()
    const started = run('echo started; sleep 1; echo late > late.txt', {
      signal: stop.signal,
      stdout: () => stop.abort(),
    })
    await expect(started).rejects.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(existsSync(join(there, 'late.txt'))).toBe(false)
  })

  it('lists files with their hashes and returns the chosen ones', async () => {
    write(root, 'a.txt', 'one')
    write(root, 'sub/b c.txt', 'two')
    await run('mkdir -p node_modules && echo x > node_modules/x && chmod +x a.txt')
    let listed: readonly { path: string; hash: string; executable: boolean }[] = []
    const files = await machine().read((all) => {
      listed = all.toSorted((left, right) => (left.path < right.path ? -1 : 1))
      return ['sub/b c.txt']
    }, new AbortController().signal)
    expect(listed.map(({ path }) => path)).toEqual(['a.txt', 'sub/b c.txt'])
    expect(listed[0]?.hash).toMatch(/^[0-9a-f]{64}$/u)
    if (!windows) expect(listed.map(({ executable }) => executable)).toEqual([true, false])
    expect([...files].map(([path, data]) => [path, data.toString()])).toEqual([
      ['sub/b c.txt', 'two'],
    ])
    expect(statSync(there).isDirectory()).toBe(true)
  })

  describe('pulling', () => {
    const pull = (replace = false) =>
      pullFromMachine({
        root,
        machine: machine(),
        state: join(base, 'state'),
        replace,
        signal: new AbortController().signal,
      })
    const here = (path: string): string => readFileSync(join(root, path), 'utf8')

    it('brings back what changed there, and only that', async () => {
      write(root, '.gitignore', 'logs/\n')
      write(root, 'a.txt', 'one')
      write(root, 'b.txt', 'one')
      write(root, 'mine.txt', 'one')
      await run('true')
      write(root, 'mine.txt', 'edited here')
      await run(
        'echo two > a.txt; rm b.txt; mkdir -p new logs; echo n > "new/f 1"; echo l > logs/x',
      )
      write(root, 'mine.txt', 'edited again')
      write(there, '.env', 'secret')
      expect(await pull()).toEqual({
        written: expect.arrayContaining(['a.txt', 'new/f 1']),
        removed: ['b.txt'],
        conflicts: [],
        skipped: [],
      })
      expect([here('a.txt'), here('new/f 1'), here('mine.txt')]).toEqual([
        'two\n',
        'n\n',
        'edited again',
      ])
      for (const path of ['b.txt', 'logs', '.env']) expect(existsSync(join(root, path))).toBe(false)
      expect(await pull()).toMatchObject({ written: [], removed: [] })
      expect(await run('cat mine.txt')).toMatchObject({ out: 'edited again', sent: 1 })
    })

    it('touches nothing when a file changed on both sides', async () => {
      write(root, 'a.txt', 'one')
      write(root, 'b.txt', 'one')
      await run('echo two > a.txt; echo two > b.txt')
      write(root, 'a.txt', 'mine')
      expect(await pull()).toMatchObject({ written: [], conflicts: ['a.txt'] })
      expect([here('a.txt'), here('b.txt')]).toEqual(['mine', 'one'])
      await pull(true)
      expect([here('a.txt'), here('b.txt')]).toEqual(['two\n', 'two\n'])
    })

    it('deletes nothing when the project is gone there', async () => {
      write(root, 'a.txt', 'one')
      await run('true')
      rmSync(there, { recursive: true })
      expect(await pull()).toMatchObject({ written: [], removed: [] })
      expect(here('a.txt')).toBe('one')
    })

    it.skipIf(windows)('never writes through a link here', async () => {
      write(root, 'a.txt', 'one')
      await run('mkdir gen && echo x > gen/f')
      mkdirSync(join(base, 'elsewhere'))
      symlinkSync(join(base, 'elsewhere'), join(root, 'gen'))
      expect(await pull()).toMatchObject({ written: [], skipped: ['gen/f'] })
      expect(existsSync(join(base, 'elsewhere', 'f'))).toBe(false)
    })
  })
})

it('keeps a pulled file out of .git, however the machine spells it', async () => {
  write(root, '.git/hooks/keep', '')
  write(root, 'Source Folder/old.txt', 'one')
  const content = Buffer.from('from the machine')
  const hash = hashOf(content)
  const offered = ['.git', '.GIT', 'GIT~1', 'Source Folder'].map((folder) => `${folder}/hooks/new`)
  const machine: Machine = {
    id: 'there',
    label: 'a machine that names what it likes',
    run: () => Promise.reject(new Error('not used')),
    write: () => Promise.reject(new Error('not used')),
    read: async (choose) =>
      new Map(
        choose(offered.map((path) => ({ path, hash, executable: true }))).map((path) => [
          path,
          content,
        ]),
      ),
    close: () => Promise.resolve(),
  }
  const result = await pullFromMachine({
    root,
    machine,
    state: join(base, 'state'),
    replace: true,
    signal: new AbortController().signal,
  })
  expect(readdirSync(join(root, '.git', 'hooks'))).toEqual(['keep'])
  // Elsewhere `GIT~1` is a name like any other.
  expect(result.skipped).toEqual(windows ? ['GIT~1/hooks/new'] : [])
  expect(result.written).toContain('Source Folder/hooks/new')
})

it('refuses names from a machine that would leave the project or that Windows cannot hold', () => {
  for (const path of ['../a', 'a/../../b', '/etc/passwd', 'a//b', './a', 'a\\b', 'a\nb'])
    expect(canHold(path, false)).toBe(false)
  for (const path of [
    'a:b',
    'con',
    'x/NUL.txt',
    'a.',
    'a ',
    'what?',
    'GIT~1/hooks/x',
    'NODE_M~1/x',
  ])
    expect([canHold(path, true), canHold(path, false)]).toEqual([false, true])
  for (const path of ['src/a b.ts', 'notes~draft.md', 'a-long-name~1.txt'])
    expect(canHold(path, true)).toBe(true)
})
