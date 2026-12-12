import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createConnection, createServer } from 'node:net'
import { PassThrough, Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { startBoxBridge } from '../../src/bridge/box-side.js'
import { runLaptopBridge } from '../../src/bridge/laptop-side.js'

const totalBytes = 200_000_000
const environmentValue = (name: string): string | undefined => process.env[name]

async function verifyCappedHeap(): Promise<void> {
  let receivedBytes = 0
  const receivedHash = createHash('sha256')
  const target = createServer((socket) => {
    socket.on('data', (data: Buffer) => {
      socket.pause()
      receivedBytes += data.length
      receivedHash.update(data)
      setTimeout(() => socket.resume(), 1)
    })
    socket.on('end', () => socket.end(receivedHash.digest('hex')))
  })
  target.listen(0, '127.0.0.1')
  await once(target, 'listening')
  const address = target.address()
  if (address === null || typeof address === 'string') throw new Error('Missing target port')

  const boxToLaptop = new PassThrough({ highWaterMark: 16 * 1024 })
  const laptopToBox = new PassThrough({ highWaterMark: 16 * 1024 })
  const laptop = runLaptopBridge({
    input: boxToLaptop,
    output: laptopToBox,
    target: { host: '127.0.0.1', port: address.port },
  })
  const box = await startBoxBridge({
    input: laptopToBox,
    output: boxToLaptop,
    listen: { host: '127.0.0.1', port: 0 },
  })

  let peakMemory = 0
  let peakRss = 0
  const sample = setInterval(() => {
    const memory = process.memoryUsage()
    peakMemory = Math.max(peakMemory, memory.heapUsed + memory.external)
    peakRss = Math.max(peakRss, memory.rss)
  }, 25)
  let remaining = totalBytes
  try {
    const client = createConnection({ host: '127.0.0.1', port: box.port })
    await once(client, 'connect')
    const response: Buffer[] = []
    client.on('data', (chunk: Buffer) => response.push(chunk))
    const ended = once(client, 'end')
    const expectedHash = createHash('sha256')
    async function* source(): AsyncIterable<Buffer> {
      let sequence = 0
      while (remaining > 0) {
        const chunk = Buffer.alloc(Math.min(65_536, remaining), sequence % 251)
        chunk.writeUInt32BE(sequence >>> 0, 0)
        expectedHash.update(chunk)
        remaining -= chunk.length
        sequence++
        yield chunk
      }
    }
    await pipeline(Readable.from(source()), client)
    await ended
    expect(receivedBytes).toBe(totalBytes)
    expect(Buffer.concat(response).toString()).toBe(expectedHash.digest('hex'))
    expect(peakMemory).toBeLessThan(96 * 1024 * 1024)
    process.stdout.write(
      `BRIDGE_BACKPRESSURE_OK bytes=${totalBytes} heap_plus_external=${peakMemory} rss=${peakRss}\n`,
    )
  } finally {
    clearInterval(sample)
    box.close()
    await Promise.allSettled([box.done, laptop])
    boxToLaptop.destroy()
    laptopToBox.destroy()
    if (target.listening) {
      const closed = once(target, 'close')
      target.close()
      await closed
    }
  }
}

describe('bridge backpressure', () => {
  it('carries 200 MB to a slow laptop target with bounded memory', async () => {
    if (environmentValue('OCB_BRIDGE_HEAP_INNER') === '1') {
      await verifyCappedHeap()
      return
    }
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve) => {
        const child = execFile(
          process.execPath,
          [
            '--max-old-space-size=128',
            'node_modules/vitest/vitest.mjs',
            'run',
            fileURLToPath(import.meta.url),
            '--maxWorkers=1',
          ],
          {
            cwd: process.cwd(),
            env: { ...process.env, OCB_BRIDGE_HEAP_INNER: '1' },
            timeout: 160_000,
            maxBuffer: 4 * 1024 * 1024,
          },
          (error, stdout, stderr) => {
            const code = error === null ? 0 : ((error as { code?: number }).code ?? 1)
            resolve({ code, stdout, stderr })
          },
        )
        child.on('error', () => {})
      },
    )
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0)
    expect(result.stdout).toContain('BRIDGE_BACKPRESSURE_OK bytes=200000000')
  }, 180_000)
})
