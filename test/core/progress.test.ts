import { Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { progressLine } from '../../src/verbs/progress.js'

type FakeStderr = NodeJS.WriteStream & { readonly text: () => string; readonly writes: string[] }

function fake(terminal: boolean): FakeStderr {
  const writes: string[] = []
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      writes.push(chunk.toString())
      callback()
    },
  }) as unknown as FakeStderr
  Object.defineProperty(stream, 'isTTY', { value: terminal })
  Object.defineProperty(stream, 'writes', { value: writes })
  Object.defineProperty(stream, 'text', { value: () => writes.join('') })
  return stream
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('the progress line', () => {
  it('writes nothing when the push takes under 2 s', () => {
    const stderr = fake(true)
    const say = progressLine(stderr)
    say('Sending 1 MB of 2 MB')
    vi.advanceTimersByTime(1_000)
    say('The box is putting the files in place')
    vi.advanceTimersByTime(999)
    say(undefined)
    expect(stderr.text()).toBe('')
  })

  it('writes nothing when stderr is not a terminal', () => {
    const stderr = fake(false)
    const say = progressLine(stderr)
    say('Sending 1 MB of 2 MB')
    vi.advanceTimersByTime(5_000)
    say('The box is putting the files in place')
    vi.advanceTimersByTime(5_000)
    say(undefined)
    expect(stderr.text()).toBe('')
  })

  it('rewrites one line in place after 2 s and clears it at the end', () => {
    const stderr = fake(true)
    const say = progressLine(stderr)
    say('Sending 1 MB of 2 MB')
    vi.advanceTimersByTime(2_000)
    expect(stderr.writes).toEqual(['\rSending 1 MB of 2 MB\x1b[K'])
    say('Sending 2 MB of 2 MB')
    // The latest text goes on the same line; nothing stacks up.
    expect(stderr.writes).toEqual([
      '\rSending 1 MB of 2 MB\x1b[K',
      '\rSending 2 MB of 2 MB\x1b[K',
    ])
    say(undefined)
    expect(stderr.writes).toEqual([
      '\rSending 1 MB of 2 MB\x1b[K',
      '\rSending 2 MB of 2 MB\x1b[K',
      '\r\x1b[K',
    ])
  })

  it('shows only the latest text when it changes before 2 s are up', () => {
    const stderr = fake(true)
    const say = progressLine(stderr)
    say('Sending 1 MB of 2 MB')
    vi.advanceTimersByTime(1_000)
    say('The box is putting the files in place')
    vi.advanceTimersByTime(1_000)
    expect(stderr.writes).toEqual(['\rThe box is putting the files in place\x1b[K'])
    say(undefined)
    expect(stderr.writes).toEqual([
      '\rThe box is putting the files in place\x1b[K',
      '\r\x1b[K',
    ])
  })
})
