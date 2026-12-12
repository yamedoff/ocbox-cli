import { createServer, type Server, type Socket } from 'node:net'
import type { Readable, Writable } from 'node:stream'
import {
  BridgeFrameWriter,
  BridgeProtocolError,
  decodeBridgeFrames,
  type LoopbackEndpoint,
  waitForDrain,
} from './protocol.js'

interface BoxBridgeOptions {
  input: Readable
  output: Writable
  listen: LoopbackEndpoint | { host: '127.0.0.1'; port: 0 }
}

export interface BoxBridge {
  port: number
  done: Promise<void>
  close: () => void
}

interface StreamState {
  socket: Socket
  receivedClose: boolean
  reset: boolean
}

/** Runs on the remote box. Stdout carries frames only; diagnostics use stderr. */
export async function startBoxBridge(options: BoxBridgeOptions): Promise<BoxBridge> {
  const streams = new Map<number, StreamState>()
  let nextStreamId = 1
  let closing = false
  let failure: Error | undefined
  let server: Server

  const close = (): void => {
    if (closing) return
    closing = true
    server.close()
    for (const { socket } of streams.values()) socket.destroy()
    options.input.destroy()
  }
  const fail = (error: Error): void => {
    failure ??= error
    close()
    options.output.destroy()
  }
  const writer = new BridgeFrameWriter(options.output, fail)
  const send = (frame: Parameters<BridgeFrameWriter['write']>[0]): void => {
    writer.write(frame).catch(fail)
  }
  const reset = (streamId: number, state: StreamState): void => {
    if (state.reset || closing) return
    state.reset = true
    streams.delete(streamId)
    state.socket.destroy()
    send({ version: 1, type: 'reset', streamId })
  }

  server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.setNoDelay(true)
    if (closing || nextStreamId > 0xffff_ffff) {
      socket.destroy()
      return
    }
    const streamId = nextStreamId++
    const state: StreamState = { socket, receivedClose: false, reset: false }
    streams.set(streamId, state)
    send({ version: 1, type: 'open', streamId })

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
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error)
    server.once('error', onError)
    server.listen(options.listen.port, options.listen.host, () => {
      server.off('error', onError)
      resolve()
    })
  })
  server.on('error', fail)
  const address = server.address()
  if (address === null || typeof address === 'string')
    throw new Error('Bridge listener has no port')

  const done = (async (): Promise<void> => {
    try {
      for await (const frame of decodeBridgeFrames(options.input)) {
        if (frame.type === 'open') throw new BridgeProtocolError()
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
  })()

  return { port: address.port, done, close }
}
