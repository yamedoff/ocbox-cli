import { createConnection, type Socket } from 'node:net'
import type { Readable, Writable } from 'node:stream'
import {
  type BridgeFrame,
  BridgeFrameWriter,
  BridgeProtocolError,
  decodeBridgeFrames,
  type LoopbackEndpoint,
  waitForDrain,
} from './protocol.js'

interface LaptopBridgeOptions {
  input: Readable
  output: Writable
  target: LoopbackEndpoint
}

interface StreamState {
  socket: Socket
  receivedClose: boolean
  reset: boolean
}

/** Runs in the ocbox laptop process and wraps an SSH subprocess's stdin/stdout. */
export async function runLaptopBridge(options: LaptopBridgeOptions): Promise<void> {
  const streams = new Map<number, StreamState>()
  let highestOpenId = 0
  let closing = false
  let failure: Error | undefined

  const close = (): void => {
    if (closing) return
    closing = true
    for (const { socket } of streams.values()) socket.destroy()
    options.input.destroy()
  }
  const fail = (error: Error): void => {
    failure ??= error
    close()
    options.output.destroy()
  }
  const writer = new BridgeFrameWriter(options.output, fail)
  const send = (frame: BridgeFrame): void => {
    writer.write(frame).catch(fail)
  }
  const reset = (streamId: number, state: StreamState): void => {
    if (state.reset || closing) return
    state.reset = true
    streams.delete(streamId)
    state.socket.destroy()
    send({ version: 1, type: 'reset', streamId })
  }
  const open = (streamId: number): void => {
    const socket = createConnection({
      allowHalfOpen: true,
      host: options.target.host,
      port: options.target.port,
    })
    socket.setNoDelay(true)
    const state: StreamState = { socket, receivedClose: false, reset: false }
    streams.set(streamId, state)

    socket.on('data', (data: Buffer) => {
      socket.pause()
      writer
        .write({ version: 1, type: 'data', streamId, data })
        .then(() => {
          if (!closing && !state.reset && !socket.destroyed) socket.resume()
        })
        .catch(fail)
    })
    socket.on('end', () => {
      if (!closing && !state.reset) send({ version: 1, type: 'close', streamId })
    })
    socket.on('error', () => reset(streamId, state))
    socket.on('close', () => {
      streams.delete(streamId)
      if (!state.receivedClose) reset(streamId, state)
    })
  }

  try {
    for await (const frame of decodeBridgeFrames(options.input)) {
      if (frame.type === 'open') {
        if (frame.streamId <= highestOpenId) throw new BridgeProtocolError()
        highestOpenId = frame.streamId
        open(frame.streamId)
        continue
      }
      const state = streams.get(frame.streamId)
      if (state === undefined) continue // A late frame for an already closed TCP connection.
      if (frame.type === 'reset') {
        state.reset = true
        streams.delete(frame.streamId)
        state.socket.destroy()
      } else if (frame.type === 'close') {
        state.receivedClose = true
        state.socket.end()
      } else if (
        frame.type === 'data' &&
        !state.reset &&
        !state.socket.destroyed &&
        !state.socket.writableEnded
      ) {
        try {
          if (!state.socket.write(frame.data)) await waitForDrain(state.socket)
        } catch {
          reset(frame.streamId, state)
        }
      }
    }
    if (failure !== undefined) throw failure
  } catch (error) {
    fail(error instanceof Error ? error : new Error('Bridge input failed'))
    throw failure
  } finally {
    close()
    await writer.finish()
  }
}
