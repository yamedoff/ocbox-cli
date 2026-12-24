import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type RequestListener, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { keepTunnel, listenerLine } from '../../src/remote-agent/tunnel.js'

/** The machine is this computer with another home, reached through `sh`. */
describe.skipIf(process.platform === 'win32')('the way back from the machine', () => {
  let home: string
  let server: Server
  let handle: RequestListener
  let stop: AbortController
  const started: ChildProcess[] = []

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'ocbox-tunnel-'))
    stop = new AbortController()
    server = createServer((ask, answer) => handle(ask, answer))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
  })
  afterEach(async () => {
    stop.abort()
    for (const child of started.splice(0)) child.kill()
    server.closeAllConnections()
    server.close()
    await sleep(50)
    rmSync(home, { recursive: true, force: true })
  })

  const open = (keep = true, signal = stop.signal): Promise<void> =>
    keepTunnel(
      async () => ({
        program: 'sh',
        // A login script that talks must not spoil the connection.
        args: ['-c', `echo welcome; ${listenerLine('test', keep)}`],
        environment: { ...process.env, HOME: home },
      }),
      { port: (server.address() as AddressInfo).port, key: 'the-real-key' },
      signal,
    )
  const there = (): { port: number; key: string } => {
    const [, port, key] =
      /^OCBOX_PORT=(\d+)\nOCBOX_KEY=(\w+)\n$/u.exec(
        readFileSync(join(home, '.ocbox', 'agent', 'test'), 'utf8'),
      ) ?? []
    return { port: Number(port), key: String(key) }
  }
  const ask = async (path: string, body?: Buffer, key = there().key) => {
    const asking = request({
      host: '127.0.0.1',
      port: there().port,
      path,
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${key}`, 'x-own': 'kept' },
    })
    asking.end(body)
    const [answer] = await once(asking, 'response')
    const chunks: Buffer[] = []
    for await (const chunk of answer) chunks.push(chunk)
    return { status: answer.statusCode, headers: answer.headers, body: Buffer.concat(chunks) }
  }

  it('carries large requests and answers, many at a time, with the real key', async () => {
    handle = async (ask, answer) => {
      expect(ask.headers).toMatchObject({
        authorization: 'Bearer the-real-key',
        'x-api-key': 'the-real-key',
        'x-own': 'kept',
      })
      answer.writeHead(201, { 'content-type': 'x/y' })
      for await (const chunk of ask) answer.write(chunk)
      answer.end()
    }
    await open()
    const bodies = [10, 3_000_000, 200_000, 1, 900_000].map((size) => randomBytes(size))
    const answers = await Promise.all(bodies.map((body) => ask('/v1/messages', body)))
    for (const [at, { status, headers, body }] of answers.entries()) {
      expect([status, headers['content-type']]).toEqual([201, 'x/y'])
      expect(body.equals(bodies[at] as Buffer)).toBe(true)
    }
  })

  it('passes an answer on while it is being written, and stops it when nobody listens', async () => {
    let gone = false
    handle = (_, answer) => {
      answer.write('first')
      answer.once('close', () => {
        gone = true
      })
    }
    await open()
    const { port, key } = there()
    const asking = request({
      host: '127.0.0.1',
      port,
      path: '/v1/x',
      headers: { 'x-api-key': key },
    })
    asking.on('error', () => {})
    asking.end()
    const [answer] = await once(asking, 'response')
    expect(String((await once(answer, 'data'))[0])).toBe('first')
    asking.destroy()
    for (let tries = 0; !gone && tries < 50; tries += 1) await sleep(20)
    expect(gone).toBe(true)
  })

  it('answers nobody else on the machine, and only for the model', async () => {
    let reached = 0
    handle = (_, answer) => {
      reached += 1
      answer.end()
    }
    await open()
    expect((await ask('/v1/messages', undefined, 'guess')).status).toBe(401)
    expect((await ask('/management')).status).toBe(404)
    expect(reached).toBe(0)
  })

  it('comes back at the same address after the connection was lost, and takes it over', async () => {
    handle = (_, answer) => answer.end('here')
    const first = new AbortController()
    await open(true, first.signal)
    const before = there()
    // The first one still holds the address, as it does when a connection dies silently.
    await open()
    expect(there()).toEqual(before)
    expect(String((await ask('/v1/x')).body)).toBe('here')
    first.abort()
  })

  it('leaves nothing on the machine when nobody will come back', async () => {
    const own = new AbortController()
    await open(false, own.signal)
    const file = join(home, '.ocbox', 'agent', 'test')
    expect(existsSync(file)).toBe(true)
    own.abort()
    for (let tries = 0; existsSync(file) && tries < 50; tries += 1) await sleep(20)
    expect(existsSync(file)).toBe(false)
  })

  it('says why it did not open', async () => {
    const broken = keepTunnel(
      async () => ({ program: 'sh', args: ['-c', 'echo "node: not found" >&2; exit 127'] }),
      { port: 1, key: 'x' },
      stop.signal,
    )
    await expect(broken).rejects.toThrow('node: not found')
  })
})
