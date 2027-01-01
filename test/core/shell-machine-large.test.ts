import { describe, expect, it, vi } from 'vitest'
import { ShellMachine } from '../../src/targets/shell-machine.js'
import { TargetError } from '../../src/targets/contract.js'

describe('a shell machine with a large file', () => {
  it('refuses a file above 256 MiB before anything is sent', async () => {
    const start = vi.fn(() => {
      throw new Error('nothing should start')
    })
    const read = vi.fn(() => Promise.resolve(Buffer.alloc(0)))
    const machine = new ShellMachine({
      id: 'here',
      label: 'this machine',
      folder: '/tmp',
      start,
    })
    const running = machine.run({
      changes: {
        write: [
          {
            path: 'big.bin',
            size: 256 * 1024 * 1024 + 1,
            read,
            hash: 'a'.repeat(64),
            executable: false,
            base: null,
          },
        ],
        remove: [],
      },
      command: 'echo hi',
      folder: '',
      known: false,
      signal: new AbortController().signal,
      applied: () => {},
      stdout: () => {},
      stderr: () => {},
    })
    await expect(running).rejects.toBeInstanceOf(TargetError)
    await expect(running).rejects.toThrow(/big\.bin.*larger than 256 MB/)
    expect(start).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })
})
