import { once } from 'node:events'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { type BoxBridge, startBoxBridge } from '../../src/bridge/box-side.js'
import { runLaptopBridge } from '../../src/bridge/laptop-side.js'
import { encodeBridgeFrame } from '../../src/bridge/protocol.js'

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Missing test port')
  return address.port
}

async function stopListening(server: Server): Promise<void> {
  if (!server.listening) return
  const closed = once(server, 'close')
  server.close()
  await closed
}

async function pair(targetPort: number): Promise<{
  box: BoxBridge
  laptop: Promise<void>
  cleanup: () => Promise<void>
}> {
  const boxToLaptop = new PassThrough({ highWaterMark: 16 * 1024 })
  const laptopToBox = new PassThrough({ highWaterMark: 16 * 1024 })
  const laptop = runLaptopBridge({
    input: boxToLaptop,
    output: laptopToBox,
    target: { host: '127.0.0.1', port: targetPort },
  })
  const box = await startBoxBridge({
    input: laptopToBox,
    output: boxToLaptop,
    listen: { host: '127.0.0.1', port: 0 },
  })
  return {
    box,
    laptop,
    cleanup: async () => {
      box.close()
      await Promise.allSettled([box.done, laptop])
      boxToLaptop.destroy()
      laptopToBox.destroy()
    },
  }
}

async function roundTrip(port: number, payload: Buffer): Promise<Buffer> {
  const socket = createConnection({ host: '127.0.0.1', port })
  await once(socket, 'connect')
  const chunks: Buffer[] = []
  socket.on('data', (chunk: Buffer) => chunks.push(chunk))
  const closed = once(socket, 'close')
  socket.end(payload)
  await closed
  return Buffer.concat(chunks)
}

describe('bridge transport', () => {
  it('multiplexes binary streams and preserves half-close responses', async () => {
    const target = createServer((socket) => {
      socket.on('data', (data) => socket.write(data))
    })
    const targetPort = await listen(target)
    const bridge = await pair(targetPort)
    try {
      const payloads = Array.from({ length: 20 }, (_, index) => {
        const payload = Buffer.alloc(index * 7919)
        for (let offset = 0; offset < payload.length; offset++) {
          payload[offset] = (offset * 31 + index) % 256
        }
        return payload
      })
      const actual = await Promise.all(
        payloads.map((payload) => roundTrip(bridge.box.port, payload)),
      )
      expect(actual.map((payload) => payload.length)).toEqual(
        payloads.map((payload) => payload.length),
      )
      for (let index = 0; index < payloads.length; index++) {
        expect(actual[index]?.equals(payloads[index] as Buffer)).toBe(true)
      }
      expect(bridge.box.port).toBeGreaterThan(0)
    } finally {
      await bridge.cleanup()
      await stopListening(target)
    }
  })

  it('resets only the stream whose laptop target refused the connection', async () => {
    const reservation = createServer()
    const targetPort = await listen(reservation)
    await stopListening(reservation)
    const bridge = await pair(targetPort)
    try {
      const closed = (socket: Socket): Promise<void> => {
        socket.on('error', () => {})
        return new Promise((resolve) => socket.once('close', resolve))
      }
      const first = createConnection({ host: '127.0.0.1', port: bridge.box.port })
      await once(first, 'connect')
      await closed(first)
      const second = createConnection({ host: '127.0.0.1', port: bridge.box.port })
      await once(second, 'connect')
      await closed(second)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(bridge.box.port).toBeGreaterThan(0)
    } finally {
      await bridge.cleanup()
    }
  })

  it('closes the listener, active sockets, and stdio session on an unknown frame', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const encoded: Buffer[] = []
    output.on('data', (chunk: Buffer) => encoded.push(chunk))
    const box = await startBoxBridge({
      input,
      output,
      listen: { host: '127.0.0.1', port: 0 },
    })
    const opened = once(output, 'data')
    const client = createConnection({ host: '127.0.0.1', port: box.port })
    await once(client, 'connect')
    const clientClosed = once(client, 'close')
    await opened
    encoded.length = 0
    const malformed = encodeBridgeFrame({ version: 1, type: 'reset', streamId: 1 })
    const privateMarker = Buffer.from('private malformed marker')
    malformed[5] = 99
    input.write(Buffer.concat([malformed, privateMarker]))

    await expect(box.done).rejects.toThrow('Invalid or unsupported bridge frame')
    await clientClosed
    const leaked = Buffer.concat(encoded)
    expect(leaked.includes(privateMarker)).toBe(false)
    expect(leaked.includes(malformed)).toBe(false)
    const late = createConnection({ host: '127.0.0.1', port: box.port })
    await expect(once(late, 'connect')).rejects.toBeDefined()
    late.destroy()
  })
})
