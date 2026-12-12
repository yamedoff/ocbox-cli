import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, get, request } from 'node:http'
import { createConnection, createServer as createTcpServer } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { runLaptopBridge } from '../../src/bridge/laptop-side.js'
import { shellJoinArgv } from '../../src/platform/shell-quote.js'

const execute = promisify(execFile)
const environmentValue = (name: string): string | undefined => process.env[name]
const bridgePath = fileURLToPath(new URL('../../dist/ocbox-bridge.js', import.meta.url))
const sseSeconds = Number(environmentValue('OCB_BRIDGE_SSE_SECONDS') ?? 600)
const describeLive = environmentValue('OCB_BRIDGE_LIVE_CHECK') === '1' ? describe : describe.skip
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function reservePort(): Promise<number> {
  const server = createTcpServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Missing live-test port')
  const closed = once(server, 'close')
  server.close()
  await closed
  return address.port
}

async function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.kill('SIGTERM')
  await exited
}

async function startSshd(directory: string): Promise<{ child: ChildProcess; config: string }> {
  if (process.getuid?.() === 0) await mkdir('/run/sshd', { recursive: true, mode: 0o755 })
  const runtime = join(directory, 'runtime')
  await mkdir(runtime, { mode: 0o700 })
  const hostKey = join(runtime, 'host-key')
  const clientKey = join(runtime, 'client-key')
  await execute('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey])
  await execute('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', clientKey])
  const authorizedKeys = join(runtime, 'authorized-keys')
  await writeFile(authorizedKeys, await readFile(`${clientKey}.pub`), { mode: 0o600 })
  const username = userInfo().username
  if (!/^[a-z_][a-z0-9_-]*$/i.test(username)) throw new Error('Unsupported SSH test username')
  const port = await reservePort()
  const sshdConfig = join(runtime, 'sshd_config')
  await writeFile(
    sshdConfig,
    [
      `Port ${port}`,
      'ListenAddress 127.0.0.1',
      'AddressFamily inet',
      `HostKey ${hostKey}`,
      `PidFile ${join(runtime, 'sshd.pid')}`,
      `AuthorizedKeysFile ${authorizedKeys}`,
      `AllowUsers ${username}`,
      'UsePAM no',
      'PubkeyAuthentication yes',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'StrictModes no',
      'LogLevel ERROR',
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
  await execute('/usr/sbin/sshd', ['-t', '-f', sshdConfig])
  const child = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', sshdConfig], {
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let diagnostics = ''
  child.stderr.on('data', (chunk: Buffer) => {
    diagnostics += chunk.toString()
  })
  child.on('error', () => {})
  cleanups.push(() => terminate(child))

  const deadline = Date.now() + 5_000
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Isolated sshd failed during startup: ${diagnostics}`)
    }
    const probe = createConnection({ host: '127.0.0.1', port })
    const connected = await new Promise<boolean>((resolve) => {
      probe.once('connect', () => resolve(true))
      probe.once('error', () => resolve(false))
    })
    probe.destroy()
    if (connected) break
    if (Date.now() >= deadline) throw new Error(`Isolated sshd did not listen: ${diagnostics}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }

  const clientConfig = join(runtime, 'ssh_config')
  await writeFile(
    clientConfig,
    [
      'Host localhost',
      'HostName 127.0.0.1',
      `Port ${port}`,
      `User ${username}`,
      `IdentityFile ${clientKey}`,
      'IdentitiesOnly yes',
      'StrictHostKeyChecking no',
      `UserKnownHostsFile ${join(runtime, 'known-hosts')}`,
      'LogLevel ERROR',
      'BatchMode yes',
      'RequestTTY no',
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
  return { child, config: clientConfig }
}

function binaryPayload(index: number): Buffer {
  const payload = Buffer.alloc(65_536 + index * 7_919, index)
  payload.writeUInt32BE(index, 0)
  payload.write('bridge-binary-body', 4, 'utf8')
  return payload
}

function expectedSse(): string {
  let expected = ''
  for (let index = 0; index < sseSeconds; index++) {
    expected += `id: ${index}\ndata: bridge-${index}-${'x'.repeat(1024)}-🙂\n\n`
  }
  return expected
}

async function responseBody(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer))
  return Buffer.concat(chunks)
}

async function getBody(port: number, path: string): Promise<{ status: number; body: Buffer }> {
  const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const outgoing = get({ host: '127.0.0.1', port, path, agent: false }, resolve)
    outgoing.once('error', reject)
  })
  return { status: response.statusCode ?? 0, body: await responseBody(response) }
}

async function upload(port: number): Promise<void> {
  const totalBytes = 20 * 1024 * 1024
  const expectedHash = createHash('sha256')
  let remaining = totalBytes
  let sequence = 0
  function* source(): Generator<Buffer> {
    while (remaining > 0) {
      const chunk = Buffer.alloc(Math.min(65_536, remaining), sequence % 251)
      chunk.writeUInt32BE(sequence, 0)
      expectedHash.update(chunk)
      remaining -= chunk.length
      sequence++
      yield chunk
    }
  }
  const outgoing = request({
    host: '127.0.0.1',
    port,
    path: '/upload',
    method: 'POST',
    agent: false,
    headers: { 'content-length': totalBytes, 'content-type': 'application/octet-stream' },
  })
  const response = new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    outgoing.once('response', resolve)
    outgoing.once('error', reject)
  })
  const received = response.then(async (incoming) => ({
    status: incoming.statusCode ?? 0,
    body: await responseBody(incoming),
  }))
  await pipeline(Readable.from(source()), outgoing)
  const result = await received
  expect(result.status).toBe(200)
  expect(JSON.parse(result.body.toString())).toEqual({
    bytes: totalBytes,
    sha256: expectedHash.digest('hex'),
  })
}

describeLive('SSH bridge live check', () => {
  it(
    'preserves 50 HTTP requests and closes all sockets when SSH dies',
    async () => {
      expect(Number.isInteger(sseSeconds) && sseSeconds >= 1).toBe(true)
      expect(dirname(bridgePath)).toContain('dist')
      const version = await execute(process.execPath, [bridgePath, '--protocol-version'])
      expect(version.stdout).toBe('1\n')
      expect(version.stderr).toBe('')

      const directory = await mkdtemp(join(tmpdir(), 'ocbox-bridge-live-'))
      cleanups.push(() => rm(directory, { recursive: true, force: true }))
      const heldResponses = new Set<import('node:http').ServerResponse>()
      const target = createHttpServer((incoming, outgoing) => {
        const path = incoming.url ?? ''
        if (incoming.method === 'POST' && path === '/upload') {
          let bytes = 0
          const hash = createHash('sha256')
          incoming.on('data', (chunk: Buffer) => {
            bytes += chunk.length
            hash.update(chunk)
          })
          incoming.on('end', () => {
            outgoing.writeHead(200, { 'content-type': 'application/json' })
            outgoing.end(JSON.stringify({ bytes, sha256: hash.digest('hex') }))
          })
        } else if (path === '/sse') {
          outgoing.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'close',
          })
          let index = 0
          const timer = setInterval(() => {
            if (index >= sseSeconds) {
              clearInterval(timer)
              outgoing.end()
              return
            }
            outgoing.write(`id: ${index}\ndata: bridge-${index}-${'x'.repeat(1024)}-🙂\n\n`)
            index++
          }, 1000)
          outgoing.on('close', () => clearInterval(timer))
        } else if (path === '/hold') {
          heldResponses.add(outgoing)
          outgoing.on('close', () => heldResponses.delete(outgoing))
        } else if (/^\/binary\/\d+$/.test(path)) {
          const index = Number(path.slice('/binary/'.length))
          const payload = binaryPayload(index)
          outgoing.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': payload.length,
          })
          outgoing.end(payload)
        } else {
          outgoing.writeHead(404)
          outgoing.end()
        }
      })
      target.listen(0, '127.0.0.1')
      await once(target, 'listening')
      const targetAddress = target.address()
      if (targetAddress === null || typeof targetAddress === 'string') {
        throw new Error('Missing HTTP target port')
      }
      cleanups.push(async () => {
        for (const response of heldResponses) response.destroy()
        target.closeAllConnections()
        if (target.listening) {
          const closed = once(target, 'close')
          target.close()
          await closed
        }
      })

      const sshd = await startSshd(directory)
      const boxPort = await reservePort()
      const remoteCommand = shellJoinArgv([
        process.execPath,
        bridgePath,
        'listen',
        `127.0.0.1:${boxPort}`,
      ])
      const ssh = spawn('ssh', ['-F', sshd.config, 'localhost', remoteCommand], {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let sshDiagnostics = ''
      ssh.stderr.on('data', (chunk: Buffer) => {
        sshDiagnostics += chunk.toString()
      })
      cleanups.push(() => terminate(ssh))
      const laptop = runLaptopBridge({
        input: ssh.stdout,
        output: ssh.stdin,
        target: { host: '127.0.0.1', port: targetAddress.port },
      })
      cleanups.push(async () => {
        try {
          await terminate(ssh)
        } finally {
          await Promise.allSettled([laptop])
        }
      })

      let listening = false
      const deadline = Date.now() + 10_000
      while (!listening) {
        const probe = createConnection({ host: '127.0.0.1', port: boxPort })
        listening = await new Promise<boolean>((resolve) => {
          probe.once('connect', () => resolve(true))
          probe.once('error', () => resolve(false))
        })
        probe.destroy()
        if (!listening) {
          expect(ssh.exitCode, sshDiagnostics).toBeNull()
          if (Date.now() >= deadline) throw new Error(`Bridge did not listen: ${sshDiagnostics}`)
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
      }

      const requests: Array<Promise<void>> = Array.from({ length: 50 }, (_, index) => {
        if (index === 0) {
          return (async () => {
            const start = Date.now()
            const result = await getBody(boxPort, '/sse')
            expect(result.status).toBe(200)
            expect(result.body.toString()).toBe(expectedSse())
            expect(Date.now() - start).toBeGreaterThanOrEqual(sseSeconds * 1000)
          })()
        }
        if (index === 1) return upload(boxPort)
        return (async () => {
          const result = await getBody(boxPort, `/binary/${index}`)
          expect(result.status).toBe(200)
          expect(result.body.equals(binaryPayload(index))).toBe(true)
        })()
      })
      await Promise.all(requests)

      const held: Array<{ socket: import('node:net').Socket; closed: Promise<void> }> = []
      for (let index = 0; index < 6; index++) {
        const socket = createConnection({ host: '127.0.0.1', port: boxPort })
        await once(socket, 'connect')
        socket.on('error', () => {})
        const closed = new Promise<void>((resolve) => socket.once('close', resolve))
        held.push({ socket, closed })
        socket.write('GET /hold HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n')
      }
      cleanups.push(() => {
        for (const { socket } of held) socket.destroy()
      })
      while (heldResponses.size < held.length) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }

      const killedAt = Date.now()
      ssh.kill('SIGKILL')
      let closeTimer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          Promise.all(held.map(({ closed }) => closed)),
          new Promise((_, reject) => {
            closeTimer = setTimeout(
              () => reject(new Error('Box sockets stayed open beyond 2 seconds')),
              2000,
            )
          }),
        ])
      } finally {
        if (closeTimer !== undefined) clearTimeout(closeTimer)
      }
      const closureMilliseconds = Date.now() - killedAt
      expect(closureMilliseconds).toBeLessThan(2000)
      process.stdout.write(
        `BRIDGE_SSH_LIVE_OK requests=50 sse_seconds=${sseSeconds} upload_bytes=20971520 close_ms=${closureMilliseconds}\n`,
      )
    },
    Math.max(30_000, (sseSeconds + 60) * 1000),
  )
})
