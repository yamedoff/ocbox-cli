import type { SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { browserCommand, PlatformBrowserOpener } from '../../src/auth/browser.js'

const URL = 'https://app.example.test/auth?state=abc'

class FakeChild extends EventEmitter {
  unref = vi.fn()
}

type Behaviour = 'exit0' | 'exit1' | 'error' | 'launched-no-exit'

/**
 * A launcher child that follows the event order Node documents for a real
 * process: a successful spawn emits `spawn` and later `exit` with the
 * launcher's code; a launcher that cannot run at all emits `error` without
 * `spawn`. `launched-no-exit` models a launcher that starts and never exits
 * before the opener's deadline.
 */
function fakeSpawn(behaviour: Behaviour): {
  readonly calls: Array<{ args: readonly string[]; command: string; options: SpawnOptions }>
  readonly child: FakeChild
  readonly impl: typeof import('node:child_process').spawn
} {
  const calls: Array<{ args: readonly string[]; command: string; options: SpawnOptions }> = []
  const child = new FakeChild()
  const impl = ((command: string, args: readonly string[], options: SpawnOptions): EventEmitter => {
    calls.push({ args, command, options })
    process.nextTick(() => {
      if (behaviour === 'error') {
        child.emit('error', new Error('cannot open'))
        return
      }
      child.emit('spawn')
      if (behaviour === 'launched-no-exit') return
      child.emit('exit', behaviour === 'exit0' ? 0 : 1)
    })
    return child
  }) as unknown as typeof import('node:child_process').spawn
  return { calls, child, impl }
}

describe('browser opener', () => {
  it('maps each platform to a non-shell invocation with the URL as one argv item', () => {
    expect(browserCommand('win32', URL)).toEqual({
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', URL],
    })
    expect(browserCommand('darwin', URL)).toEqual({ command: 'open', args: [URL] })
    expect(browserCommand('linux', URL)).toEqual({ command: 'xdg-open', args: [URL] })
    expect(browserCommand('freebsd', URL)).toBeNull()
  })

  it('reports opened only after a launcher that exits 0, and unrefs it', async () => {
    const { calls, child, impl } = fakeSpawn('exit0')
    const opener = new PlatformBrowserOpener({ platform: 'linux', spawnImpl: impl })
    await expect(opener.open(URL)).resolves.toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.options.shell).toBe(false)
    expect(calls[0]?.args).toEqual([URL])
    expect(calls[0]?.args.filter((value) => value === URL)).toHaveLength(1)
    expect(child.unref).toHaveBeenCalledTimes(1)
  })

  it('reports not opened when the launcher starts and then exits non-zero', async () => {
    // The macOS case: `open`, run without a GUI session (an SSH login or a
    // headless runner), starts and then exits 1 because no browser can take
    // the URL. Reporting that as opened hides the manual authorization URL
    // and leaves the login waiting for a browser that never came.
    const { child, impl } = fakeSpawn('exit1')
    const opener = new PlatformBrowserOpener({ platform: 'darwin', spawnImpl: impl })
    await expect(opener.open(URL)).resolves.toBe(false)
    expect(child.unref).toHaveBeenCalledTimes(1)
  })

  it('reports not opened when the launcher never exits before the deadline', async () => {
    vi.useFakeTimers()
    try {
      const { child, impl } = fakeSpawn('launched-no-exit')
      const opener = new PlatformBrowserOpener({ platform: 'linux', spawnImpl: impl })
      let outcome: boolean | undefined
      const pending = opener.open(URL).then((value) => {
        outcome = value
      })
      await vi.advanceTimersByTimeAsync(4_999)
      expect(outcome).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      await pending
      expect(outcome).toBe(false)
      expect(child.unref).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports failure when the platform has no opener or the process errors', async () => {
    const unsupported = new PlatformBrowserOpener({ platform: 'freebsd' })
    await expect(unsupported.open(URL)).resolves.toBe(false)

    const { impl } = fakeSpawn('error')
    const opener = new PlatformBrowserOpener({ platform: 'darwin', spawnImpl: impl })
    await expect(opener.open(URL)).resolves.toBe(false)
  })

  it('reports failure when the launcher cannot be started at all', async () => {
    const impl = (() => {
      throw new Error('cannot spawn')
    }) as unknown as typeof import('node:child_process').spawn
    const opener = new PlatformBrowserOpener({ platform: 'linux', spawnImpl: impl })
    await expect(opener.open(URL)).resolves.toBe(false)
  })

  it('rejects unsafe URLs without spawning', async () => {
    const { calls, impl } = fakeSpawn('exit0')
    const opener = new PlatformBrowserOpener({ platform: 'linux', spawnImpl: impl })
    await expect(opener.open('file:///etc/passwd')).resolves.toBe(false)
    await expect(opener.open('https://x.test/a\n--arg')).resolves.toBe(false)
    expect(calls).toHaveLength(0)
  })
})
