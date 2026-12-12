import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { createServer as createTcpServer, type Socket } from 'node:net'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import {
  REMOTE_BRIDGE_PROBE_SCRIPT,
  startAgentProxyForwarder,
} from '../../src/agent-remote/session.js'
import ClaudeRemote from '../../src/commands/claude.js'
import CodexRemote from '../../src/commands/codex.js'

const acceptedKey = `ocbox-local-${'b'.repeat(43)}`
const execute = promisify(execFile)

describe('remote agent session support', () => {
  it('replaces dummy auth only on the laptop loopback forwarder and streams the response', async () => {
    let forwarded:
      | { authorization: string | undefined; apiKey: string | undefined; body: string }
      | undefined
    const upstream = createServer((incoming, outgoing) => {
      const chunks: Buffer[] = []
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
      incoming.on('end', () => {
        forwarded = {
          authorization: incoming.headers.authorization,
          apiKey: incoming.headers['x-api-key'] as string,
          body: Buffer.concat(chunks).toString('utf8'),
        }
        outgoing.writeHead(200, { 'content-type': 'text/plain' })
        outgoing.write('first-')
        setImmediate(() => outgoing.end('second'))
      })
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    const address = upstream.address()
    if (address === null || typeof address === 'string') throw new Error('No upstream port')
    const forwarder = await startAgentProxyForwarder(
      `http://127.0.0.1:${address.port}`,
      acceptedKey,
    )
    try {
      const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const outgoing = request(
          {
            host: '127.0.0.1',
            port: forwarder.port,
            path: '/v1/responses?stream=true',
            method: 'POST',
            headers: {
              authorization: 'Bearer ocbox-host-dummy',
              'x-api-key': 'ocbox-host-dummy',
              'content-type': 'application/json',
            },
          },
          (incoming) => {
            const chunks: Buffer[] = []
            incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
            incoming.on('end', () =>
              resolve({
                status: incoming.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              }),
            )
          },
        )
        outgoing.once('error', reject)
        outgoing.end('{"input":"hello"}')
      })
      expect(response).toEqual({ status: 200, body: 'first-second' })
      expect(forwarded).toEqual({
        authorization: `Bearer ${acceptedKey}`,
        apiKey: acceptedKey,
        body: '{"input":"hello"}',
      })
    } finally {
      await forwarder.close()
      upstream.closeAllConnections()
      const closed = once(upstream, 'close')
      upstream.close()
      await closed
    }
  })

  it('readiness exits even when the bridge never sends FIN', async () => {
    const sockets = new Set<Socket>()
    const server = createTcpServer({ allowHalfOpen: true }, (socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      socket.resume()
      // Deliberately do not end the socket when the probe closes its writable side.
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('No probe port')
    try {
      await execute(process.execPath, ['-e', REMOTE_BRIDGE_PROBE_SCRIPT, String(address.port)], {
        timeout: 2_000,
      })
    } finally {
      for (const socket of sockets) socket.destroy()
      const closed = once(server, 'close')
      server.close()
      await closed
    }
  })

  it('exposes required remote host flags for both agent commands', () => {
    expect(ClaudeRemote.flags.host.required).toBe(true)
    expect(CodexRemote.flags.host.required).toBe(true)
  })
})
