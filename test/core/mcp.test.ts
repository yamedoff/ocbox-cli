import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Output } from '../../src/verbs/mcp.js'

describe('a long output', () => {
  it('is returned whole while it is short', () => {
    const output = new Output()
    output.add(Buffer.from('one\n'))
    output.add(Buffer.from('two\n'))
    expect(String(output)).toBe('one\ntwo\n')
  })

  it('keeps its start and its end, and says how much is missing', () => {
    const output = new Output()
    for (let line = 0; line < 50_000; line += 1) output.add(Buffer.from(`line ${line}\n`))
    const text = String(output)
    expect(text.startsWith('line 0\n')).toBe(true)
    expect(text.endsWith('line 49999\n')).toBe(true)
    const [, dropped] = /\[\.\.\. (\d+) bytes left out/u.exec(text) ?? []
    expect(Number(dropped)).toBe(538_890 - 32_000)
  })
})

/** The built `ocbox mcp`, spoken to the way an agent does. `ssh` is a stand-in that runs `sh`. */
describe.skipIf(process.platform === 'win32')('ocbox mcp', () => {
  let base: string
  let server: ChildProcess
  let environment: NodeJS.ProcessEnv
  let next = 0
  const waiting = new Map<number, (message: Record<string, never>) => void>()

  const ask = (method: string, params: object): Promise<Record<string, never>> =>
    new Promise((done) => {
      next += 1
      waiting.set(next, done)
      server.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: next, method, params })}\n`)
    })
  const call = async (name: string, args: object = {}): Promise<{ text: string; bad: boolean }> => {
    const result = await ask('tools/call', { name, arguments: args })
    const { content, isError } = result as unknown as {
      content: { text: string }[]
      isError?: boolean
    }
    return { text: content[0]?.text ?? '', bad: isError === true }
  }

  beforeEach(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-mcp-')))
    mkdirSync(join(base, 'project', '.git'), { recursive: true })
    mkdirSync(join(base, 'bin'))
    writeFileSync(join(base, 'project', 'a.txt'), 'one\n')
    writeFileSync(
      join(base, 'bin', 'ssh'),
      `#!/bin/sh\nfor line; do :; done\nHOME='${base}/there' exec sh -c "$line"\n`,
      { mode: 0o755 },
    )
    mkdirSync(join(base, 'there'))
    environment = {
      ...process.env,
      PATH: `${join(base, 'bin')}:${process.env['PATH']}`,
      HOME: base,
    }
    server = spawn(process.execPath, [resolve('dist/index.js'), 'mcp'], {
      cwd: join(base, 'project'),
      env: environment,
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    createInterface({ input: server.stdout as NodeJS.ReadableStream }).on('line', (line) => {
      const { id, result } = JSON.parse(line) as { id: number; result: Record<string, never> }
      waiting.get(id)?.(result)
    })
    const { serverInfo } = await ask('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    })
    expect(serverInfo).toMatchObject({ name: 'ocbox' })
    server.stdin?.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
  })
  afterEach(() => {
    server.kill('SIGKILL')
    rmSync(base, { recursive: true, force: true })
  })

  /** What the person types in a terminal. */
  const choose = (machine: string): Buffer =>
    execFileSync(process.execPath, [resolve('dist/index.js'), 'use', machine], {
      cwd: join(base, 'project'),
      env: environment,
    })

  it('does not let the agent name a new address to send the project to', async () => {
    const refused = { text: expect.stringContaining('ocbox use ssh:'), bad: true }
    expect(await call('use', { machine: 'ssh:other@example.net' })).toEqual(refused)
    expect(await call('run', { command: 'true', on: 'ssh:other@example.net' })).toEqual(refused)
    choose('ssh:me@example.com')
    expect(await call('run', { command: 'true', on: 'ssh:me@example.com' })).toMatchObject({
      bad: false,
    })
    expect(await call('run', { command: 'true', on: 'ssh:other@example.net' })).toEqual(refused)
    expect(await call('pull', { on: 'ssh:other@example.net' })).toEqual(refused)
    expect(await call('use')).toEqual({ text: 'ssh:me@example.com', bad: false })
  }, 20_000)

  it('edits, runs and pulls on the machine the person chose', async () => {
    const { tools } = await ask('tools/list', {})
    expect((tools as unknown as { name: string }[]).map(({ name }) => name)).toEqual([
      'run',
      'pull',
      'use',
      'create_box',
      'list_boxes',
      'open',
      'stop_box',
      'pause_box',
      'delete_box',
    ])
    expect(await call('run', { command: 'true' })).toMatchObject({ bad: true })
    choose('ssh:me@example.com')
    expect(await call('run', { command: 'cat a.txt; echo made > b.txt' })).toEqual({
      text: 'exit code 0\none\n',
      bad: false,
    })
    writeFileSync(join(base, 'project', 'a.txt'), 'two\n')
    expect(await call('run', { command: 'cat a.txt; exit 3' })).toEqual({
      text: 'exit code 3\ntwo\n',
      bad: true,
    })
    expect(await call('pull')).toEqual({ text: 'Brought back 1 file\nb.txt', bad: false })
    expect(readFileSync(join(base, 'project', 'b.txt'), 'utf8')).toBe('made\n')
    expect(await call('run', { command: 'pwd', folder: '../..' })).toMatchObject({ bad: true })
    expect(await call('list_boxes')).toMatchObject({ bad: true })
  }, 20_000)

  it('ends when the agent goes away', async () => {
    const ended = new Promise((done) => server.once('exit', done))
    server.stdin?.end()
    expect(await ended).toBe(0)
  })
})
