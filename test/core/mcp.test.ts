import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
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
  let service: Server
  let calls: { line: string; body: Record<string, unknown> }[]
  let answer: (call: { line: string; body: Record<string, unknown> }) => readonly [number, unknown]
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

  const OPTIONS = {
    cpuBox: {
      cpu: { min: 1, max: 16, default: 1 },
      memoryGib: { min: 1, max: 32, default: 2 },
      diskGib: { min: 10, max: 10, default: 10 },
      lifetimeSeconds: { min: 300, max: 43200, default: 43200 },
      examples: [{ cpu: 1, memoryGib: 2, diskGib: 10, usdPerHour: 0.0125, planHoursPerHour: 0.25 }],
    },
    gpuTypes: [],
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
    calls = []
    answer = () => [404, { error: { code: 'X', message: 'Unexpected call.' } }]
    service = createServer((request, response) => {
      let text = ''
      request.on('data', (chunk) => {
        text += chunk
      })
      request.on('end', () => {
        const seen = {
          line: `${request.method} ${request.url}`,
          body: JSON.parse(text || '{}') as Record<string, unknown>,
        }
        calls.push(seen)
        const [status, body] = answer(seen)
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(body))
      })
    })
    await new Promise<void>((done) => {
      service.listen(0, '127.0.0.1', done)
    })
    environment = {
      ...process.env,
      PATH: `${join(base, 'bin')}:${process.env['PATH']}`,
      HOME: base,
      XDG_STATE_HOME: join(base, 'state'),
      OCBOX_API_URL: `http://127.0.0.1:${(service.address() as AddressInfo).port}`,
      OCBOX_TOKEN: 'given',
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
    service.closeAllConnections()
    service.close()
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
    const listed = tools as unknown as {
      name: string
      description: string
      annotations?: { readOnlyHint?: boolean }
      inputSchema?: { properties?: Record<string, unknown> }
    }[]
    expect(listed.map(({ name }) => name)).toEqual([
      'run',
      'pull',
      'use',
      'create_box',
      'box_options',
      'list_boxes',
      'open',
      'stop_box',
      'pause_box',
      'delete_box',
    ])
    expect(JSON.stringify(listed)).not.toMatch(/\bsizes?\b/u)
    const create = listed.find(({ name }) => name === 'create_box')
    expect(create?.description).toBe(
      'Create an OpenCloudBox box and use it for this project. Say what it needs; leave a field ' +
        "out for your plan's default. It costs money while it runs and stops by itself when it " +
        'is not used. Needs a sign-in (`ocbox login`).',
    )
    expect(Object.keys(create?.inputSchema?.properties ?? {})).toEqual([
      'cpu',
      'memoryGib',
      'diskGib',
      'gpuType',
      'gpuCount',
      'lifetimeSeconds',
    ])
    expect(listed.find(({ name }) => name === 'box_options')?.annotations).toEqual({
      readOnlyHint: true,
    })
    expect(listed.find(({ name }) => name === 'list_boxes')?.description).toBe(
      'List your OpenCloudBox boxes.',
    )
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
    answer = () => [200, { data: [], nextCursor: null }]
    expect(await call('list_boxes')).toEqual({
      text: JSON.stringify({ boxes: [] }),
      bad: false,
    })
  }, 20_000)

  it('creates a box with the fields it was given and answers with the machine and its shape', async () => {
    answer = ({ line }) => {
      if (line === 'GET /v1/projects?limit=100')
        return [200, { data: [{ id: 'prj_1', name: 'project' }], nextCursor: null }]
      if (line === 'POST /v1/projects/prj_1/sessions') return [202, { session: { id: 'ses_9' } }]
      return [
        200,
        {
          id: 'ses_9',
          normalizedState: 'running',
          effectiveSpec: {
            cpu: 3,
            memoryGib: 6,
            diskGib: 10,
            gpuType: 'h200',
            gpuCount: 4,
            usdPerHour: 0.0375,
          },
        },
      ]
    }
    const made = await call('create_box', { cpu: 3 })
    expect(made).toEqual({
      text: 'This project now runs on box:ses_9: 3 CPU, 6 GB, 10 GB disk, 4 h200, $0.0375 an hour',
      bad: false,
    })
    expect(calls.find(({ line }) => line === 'POST /v1/projects/prj_1/sessions')?.body).toEqual({
      requestedSpec: { cpu: 3 },
    })
    calls = []
    answer = ({ line }) => {
      if (line === 'GET /v1/projects?limit=100')
        return [200, { data: [{ id: 'prj_1', name: 'project' }], nextCursor: null }]
      if (line === 'POST /v1/projects/prj_1/sessions') return [202, { session: { id: 'ses_10' } }]
      return [
        200,
        { id: 'ses_10', normalizedState: 'running', effectiveSpec: { cpu: 4, memoryGib: 8 } },
      ]
    }
    expect(await call('create_box')).toEqual({
      text: 'This project now runs on box:ses_10: 4 CPU, 8 GB',
      bad: false,
    })
    expect(calls.find(({ line }) => line === 'POST /v1/projects/prj_1/sessions')?.body).toEqual({
      requestedSpec: {},
    })
    expect(
      await call('create_box', { memoryGib: 8, gpuType: 'h200', lifetimeSeconds: 600 }),
    ).toEqual({
      text: 'This project now runs on box:ses_10: 4 CPU, 8 GB',
      bad: false,
    })
    expect(
      calls.filter(({ line }) => line === 'POST /v1/projects/prj_1/sessions').at(-1)?.body,
    ).toEqual({
      requestedSpec: { memoryGib: 8, gpuType: 'h200', lifetimeSeconds: 600 },
    })
  }, 20_000)

  it('refuses an unknown argument to create_box', async () => {
    for (const args of [{ surprise: true }, { cpu: 3, surprise: true }]) {
      const refused = await call('create_box', args)
      expect(refused.bad).toBe(true)
      expect(refused.text).toContain('surprise')
    }
    expect(calls).toHaveLength(0)
  }, 20_000)

  it('passes a create refusal message and next step to the agent', async () => {
    const message = 'No box was created. cpu 32 is above 16, the most your plan allows.'
    const nextStep =
      'Change the fields listed in problems and send the request again. box_options lists what your plan allows.'
    answer = ({ line }) => {
      if (line === 'GET /v1/projects?limit=100')
        return [200, { data: [{ id: 'prj_1', name: 'project' }], nextCursor: null }]
      if (line === 'POST /v1/projects/prj_1/sessions')
        return [
          422,
          {
            error: {
              code: 'VALIDATION_ERROR',
              reasonCode: 'box_request_refused',
              message,
              nextStep,
            },
          },
        ]
      return [500, {}]
    }
    const refused = await call('create_box', { cpu: 32 })
    expect(refused).toEqual({ text: `${message} ${nextStep}`, bad: true })
  }, 20_000)

  it('returns what box_options answers unchanged, without calling the boxes', async () => {
    answer = ({ line }) => (line === 'GET /v1/box-options' ? [200, OPTIONS] : [500, {}])
    expect(await call('box_options')).toEqual({ text: JSON.stringify(OPTIONS), bad: false })
    expect(calls.map(({ line }) => line)).toEqual(['GET /v1/box-options'])
  }, 20_000)

  it('lists boxes with their shape fields and never calls the options', async () => {
    answer = ({ line }) =>
      line === 'GET /v1/sessions?limit=100'
        ? [
            200,
            {
              data: [
                {
                  id: 'ses_1',
                  normalizedState: 'running',
                  effectiveSpec: { cpu: 4, memoryGib: 8, diskGib: 10, usdPerHour: 0.05 },
                },
                {
                  id: 'ses_2',
                  normalizedState: 'stopped',
                  effectiveSpec: { cpu: 16, memoryGib: 192, gpuType: 'h200', gpuCount: 2 },
                },
                { id: 'ses_3', normalizedState: 'running' },
              ],
              nextCursor: null,
            },
          ]
        : [500, {}]
    expect(await call('list_boxes')).toEqual({
      text: JSON.stringify({
        boxes: [
          { id: 'ses_1', state: 'running', cpu: 4, memoryGib: 8, diskGib: 10 },
          { id: 'ses_2', state: 'stopped', cpu: 16, memoryGib: 192, gpuType: 'h200', gpuCount: 2 },
          { id: 'ses_3', state: 'running' },
        ],
      }),
      bad: false,
    })
    expect(calls.map(({ line }) => line)).toEqual(['GET /v1/sessions?limit=100'])
  }, 20_000)

  it('ends when the agent goes away', async () => {
    const ended = new Promise((done) => server.once('exit', done))
    server.stdin?.end()
    expect(await ended).toBe(0)
  })
})
