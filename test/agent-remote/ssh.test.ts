import { describe, expect, it } from 'vitest'
import {
  assertSshDestination,
  sshArguments,
  systemSshExecutable,
} from '../../src/agent-remote/ssh.js'

describe('system SSH transport', () => {
  it('disables shared control connections and passes one quoted remote command', () => {
    expect(sshArguments('user@machine', ['node', '/tmp/a path/bridge.js', "it's"])).toEqual([
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      '-T',
      '--',
      'user@machine',
      "node '/tmp/a path/bridge.js' 'it'\\''s'",
    ])
    expect(sshArguments('host', ['tmux', 'new-session'], true)).toContain('-tt')
  })

  it('supports interactive login shells and explicit gateway ports without a local shell', () => {
    expect(sshArguments('sandbox#secret@gateway.example', undefined, true, 2222, true)).toEqual([
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      '-o',
      'LogLevel=QUIET',
      '-o',
      'NumberOfPasswordPrompts=0',
      '-p',
      '2222',
      '-tt',
      '--',
      'sandbox#secret@gateway.example',
    ])
    expect(sshArguments('host', ['printf', '%s', 'a b', "it's"], false, 22).at(-1)).toBe(
      "printf %s 'a b' 'it'\\''s'",
    )
    for (const port of [0, -1, 65_536, 1.5, Number.NaN]) {
      expect(() => sshArguments('host', ['hostname'], false, port)).toThrow(/SSH port/)
    }
    expect(systemSshExecutable('win32')).toBe('ssh.exe')
    expect(systemSshExecutable('darwin')).toBe('ssh')
    expect(systemSshExecutable('linux')).toBe('ssh')
  })

  it('rejects option injection and whitespace/control destinations', () => {
    for (const host of ['', '-oProxyCommand=bad', 'host other', 'host\nother', 'host\u0000other']) {
      expect(() => assertSshDestination(host)).toThrow(/one non-empty SSH destination/)
    }
    expect(() => assertSshDestination('user@machine')).not.toThrow()
  })

  it('rejects empty commands and NUL bytes in remote arguments', () => {
    expect(() => sshArguments('host', [])).toThrow(/remote command/)
    expect(() => sshArguments('host', ['node', 'bad\u0000path'])).toThrow(/NUL/)
  })
})
