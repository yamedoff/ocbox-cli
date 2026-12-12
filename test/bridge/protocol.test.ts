import { describe, expect, it } from 'vitest'
import {
  type BridgeFrame,
  BridgeProtocolError,
  decodeBridgeFrames,
  encodeBridgeFrame,
  MAX_BRIDGE_DATA_BYTES,
  MAX_BRIDGE_FRAME_BYTES,
  parseLoopbackEndpoint,
} from '../../src/bridge/protocol.js'

async function* chunks(...values: Uint8Array[]): AsyncIterable<Uint8Array> {
  yield* values
}

async function collect(input: AsyncIterable<Uint8Array>): Promise<BridgeFrame[]> {
  const frames: BridgeFrame[] = []
  for await (const frame of decodeBridgeFrames(input)) frames.push(frame)
  return frames
}

const binary = Buffer.from([0, 255, 1, 2, 3, ...Buffer.from('日本語🙂')])
const frames: BridgeFrame[] = [
  { version: 1, type: 'open', streamId: 1 },
  { version: 1, type: 'data', streamId: 1, data: binary },
  { version: 1, type: 'close', streamId: 1 },
  { version: 1, type: 'reset', streamId: 2 },
]

describe('bridge protocol', () => {
  it('round-trips every frame kind across every two-chunk boundary', async () => {
    const encoded = Buffer.concat(frames.map((frame) => encodeBridgeFrame(frame)))
    expect(encoded.byteLength).toBeLessThan(MAX_BRIDGE_FRAME_BYTES)
    for (let split = 0; split <= encoded.byteLength; split++) {
      expect(await collect(chunks(encoded.subarray(0, split), encoded.subarray(split)))).toEqual(
        frames,
      )
    }
  })

  it('accepts an exactly 1 MiB frame and rejects one more byte before allocation', async () => {
    const data = Buffer.alloc(MAX_BRIDGE_DATA_BYTES, 42)
    const frame: BridgeFrame = { version: 1, type: 'data', streamId: 7, data }
    const encoded = encodeBridgeFrame(frame)
    expect(encoded.byteLength).toBe(MAX_BRIDGE_FRAME_BYTES)
    expect(await collect(chunks(encoded))).toEqual([frame])
    expect(() => encodeBridgeFrame({ ...frame, data: Buffer.alloc(data.length + 1) })).toThrow(
      BridgeProtocolError,
    )

    const prefix = Buffer.alloc(10)
    prefix.writeUInt32BE(MAX_BRIDGE_FRAME_BYTES - 3, 0)
    prefix[4] = 1
    prefix[5] = 2
    prefix.writeUInt32BE(7, 6)
    let bodyRequested = false
    async function* input(): AsyncIterable<Uint8Array> {
      yield prefix
      bodyRequested = true
      yield Buffer.alloc(1)
    }
    await expect(collect(input())).rejects.toBeInstanceOf(BridgeProtocolError)
    expect(bodyRequested).toBe(false)
  })

  it('rejects every truncated prefix', async () => {
    const encoded = encodeBridgeFrame(frames[1] as BridgeFrame)
    for (let length = 1; length < encoded.byteLength; length++) {
      await expect(collect(chunks(encoded.subarray(0, length)))).rejects.toBeInstanceOf(
        BridgeProtocolError,
      )
    }
  })

  it('rejects unknown versions and types, zero ids, and payloads on control frames', async () => {
    const valid = encodeBridgeFrame({ version: 1, type: 'open', streamId: 1 })
    const mutations = [
      { offset: 4, value: 2 },
      { offset: 5, value: 255 },
      { offset: 9, value: 0 },
    ]
    for (const mutation of mutations) {
      const malformed = Buffer.from(valid)
      malformed[mutation.offset] = mutation.value
      await expect(collect(chunks(malformed))).rejects.toThrow(
        'Invalid or unsupported bridge frame',
      )
    }
    const closeWithPayload = Buffer.concat([valid, Buffer.from('do-not-echo')])
    closeWithPayload.writeUInt32BE(valid.length - 4 + 11, 0)
    await expect(collect(chunks(closeWithPayload))).rejects.toThrow(BridgeProtocolError)
  })

  it('does not include malformed input in diagnostics', async () => {
    const encoded = encodeBridgeFrame({
      version: 1,
      type: 'data',
      streamId: 1,
      data: Buffer.from('private malformed marker'),
    })
    encoded[5] = 99
    const result = await collect(chunks(encoded)).catch((error: unknown) => error)
    expect(result).toBeInstanceOf(BridgeProtocolError)
    expect(String(result)).not.toContain('private malformed marker')
  })

  it('parses only nonzero TCP ports on IPv4 loopback', () => {
    expect(parseLoopbackEndpoint('127.0.0.1:8317')).toEqual({ host: '127.0.0.1', port: 8317 })
    for (const value of [
      'localhost:8317',
      '0.0.0.0:8317',
      '[::1]:8317',
      '127.0.0.2:8317',
      '127.0.0.1:0',
      '127.0.0.1:65536',
      '127.0.0.1:-1',
      '127.0.0.1:8317/path',
    ]) {
      expect(() => parseLoopbackEndpoint(value)).toThrow(BridgeProtocolError)
    }
  })
})
