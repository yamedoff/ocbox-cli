import type { Writable } from 'node:stream'

export const BRIDGE_PROTOCOL_VERSION = 1
export const MAX_BRIDGE_FRAME_BYTES = 1_048_576

const PREFIX_BYTES = 4
const HEADER_BYTES = 6
export const MAX_BRIDGE_DATA_BYTES = MAX_BRIDGE_FRAME_BYTES - PREFIX_BYTES - HEADER_BYTES

const FRAME_TYPES = {
  open: 1,
  data: 2,
  close: 3,
  reset: 4,
} as const

type FrameType = keyof typeof FRAME_TYPES

export type BridgeFrame =
  | { version: 1; type: Exclude<FrameType, 'data'>; streamId: number }
  | { version: 1; type: 'data'; streamId: number; data: Uint8Array }

export interface LoopbackEndpoint {
  host: '127.0.0.1'
  port: number
}

export class BridgeProtocolError extends Error {
  constructor() {
    super('Invalid or unsupported bridge frame')
    this.name = 'BridgeProtocolError'
  }
}

export function parseLoopbackEndpoint(value: string): LoopbackEndpoint {
  const match = /^127\.0\.0\.1:(\d{1,5})$/.exec(value)
  const port = match?.[1] === undefined ? Number.NaN : Number(match[1])
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new BridgeProtocolError()
  }
  return { host: '127.0.0.1', port }
}

export function encodeBridgeFrame(frame: BridgeFrame): Buffer {
  if (
    frame.version !== BRIDGE_PROTOCOL_VERSION ||
    !Number.isInteger(frame.streamId) ||
    frame.streamId < 1 ||
    frame.streamId > 0xffff_ffff
  ) {
    throw new BridgeProtocolError()
  }
  const type = FRAME_TYPES[frame.type]
  const data = frame.type === 'data' ? frame.data : undefined
  if (type === undefined || (frame.type !== 'data' && 'data' in frame)) {
    throw new BridgeProtocolError()
  }
  const bodyLength = HEADER_BYTES + (data?.byteLength ?? 0)
  if (bodyLength + PREFIX_BYTES > MAX_BRIDGE_FRAME_BYTES) throw new BridgeProtocolError()

  const encoded = Buffer.allocUnsafe(PREFIX_BYTES + bodyLength)
  encoded.writeUInt32BE(bodyLength, 0)
  encoded[4] = BRIDGE_PROTOCOL_VERSION
  encoded[5] = type
  encoded.writeUInt32BE(frame.streamId, 6)
  if (data !== undefined)
    Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(encoded, 10)
  return encoded
}

export async function* decodeBridgeFrames(
  chunks: AsyncIterable<Uint8Array>,
): AsyncIterable<BridgeFrame> {
  const header = Buffer.alloc(HEADER_BYTES)
  let headerBytes = 0
  let body: Buffer | undefined
  let bodyBytes = 0

  for await (const chunk of chunks) {
    let offset = 0
    while (offset < chunk.byteLength) {
      if (body === undefined) {
        const count = Math.min(HEADER_BYTES - headerBytes, chunk.byteLength - offset)
        header.set(chunk.subarray(offset, offset + count), headerBytes)
        headerBytes += count
        offset += count
        if (headerBytes < HEADER_BYTES) continue

        const bodyLength = header.readUInt32BE(0)
        if (bodyLength < HEADER_BYTES || bodyLength + PREFIX_BYTES > MAX_BRIDGE_FRAME_BYTES) {
          throw new BridgeProtocolError()
        }
        body = Buffer.allocUnsafe(bodyLength)
        header.copy(body, 0, 4, HEADER_BYTES)
        bodyBytes = HEADER_BYTES - PREFIX_BYTES
      }

      const count = Math.min(body.byteLength - bodyBytes, chunk.byteLength - offset)
      body.set(chunk.subarray(offset, offset + count), bodyBytes)
      bodyBytes += count
      offset += count
      if (bodyBytes < body.byteLength) continue

      const typeNumber = body[1]
      const type = Object.entries(FRAME_TYPES).find(([, value]) => value === typeNumber)?.[0] as
        | FrameType
        | undefined
      const streamId = body.readUInt32BE(2)
      if (type === undefined || body[0] !== BRIDGE_PROTOCOL_VERSION || streamId === 0) {
        throw new BridgeProtocolError()
      }
      const dataLength = body.byteLength - HEADER_BYTES
      if (type !== 'data' && dataLength !== 0) throw new BridgeProtocolError()
      const frame: BridgeFrame =
        type === 'data'
          ? {
              version: BRIDGE_PROTOCOL_VERSION,
              type,
              streamId,
              data: Buffer.from(body.subarray(HEADER_BYTES)),
            }
          : { version: BRIDGE_PROTOCOL_VERSION, type, streamId }
      headerBytes = 0
      body = undefined
      bodyBytes = 0
      yield frame
    }
  }
  if (headerBytes !== 0 || body !== undefined) throw new BridgeProtocolError()
}

export function waitForDrain(stream: Writable): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      stream.off('drain', onDrain)
      stream.off('error', onError)
      stream.off('close', onClose)
    }
    const onDrain = (): void => {
      cleanup()
      resolve()
    }
    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    const onClose = (): void => {
      cleanup()
      reject(new Error('Stream closed while waiting to write'))
    }
    stream.once('drain', onDrain)
    stream.once('error', onError)
    stream.once('close', onClose)
  })
}

/** Serializes all streams onto one stdio channel; each caller owns at most one queued frame. */
export class BridgeFrameWriter {
  private tail: Promise<void> = Promise.resolve()
  private failure: Error | undefined
  private readonly onError = (error: Error): void => this.fail(error)

  constructor(
    private readonly output: Writable,
    private readonly onFailure: (error: Error) => void,
  ) {
    output.on('error', this.onError)
  }

  write(frame: BridgeFrame): Promise<void> {
    const result = this.tail.then(async () => {
      if (this.failure !== undefined) throw this.failure
      if (!this.output.write(encodeBridgeFrame(frame))) await waitForDrain(this.output)
    })
    this.tail = result.catch((error: Error) => this.fail(error))
    return result
  }

  async finish(): Promise<void> {
    await this.tail
    this.output.off('error', this.onError)
    if (this.failure !== undefined) {
      this.output.destroy()
    } else if (!this.output.destroyed && !this.output.writableEnded) {
      this.output.end()
    }
  }

  private fail(error: Error): void {
    if (this.failure !== undefined) return
    this.failure = error
    this.onFailure(error)
  }
}
