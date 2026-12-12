import { describe, expect, it } from 'vitest'
import { assertSshDestination, sshArguments } from '../../src/agent-remote/ssh.js'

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
