import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runOnMachine } from '../../src/project/run.js'
import { openTarget } from '../../src/targets/open.js'

const SSHD = '/usr/sbin/sshd'

/** The real `ssh` against a real `sshd`, started for this test under this user. */
describe.skipIf(!existsSync(SSHD))('an SSH machine', () => {
  let base: string
  let server: ChildProcess
  let address: string
  let path: string | undefined

  beforeAll(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-sshd-')))
    for (const name of ['host', 'user'])
      spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(base, name)])
    writeFileSync(join(base, 'authorized'), readFileSync(join(base, 'user.pub')), { mode: 0o600 })
    const port = await freePort()
    writeFileSync(
      join(base, 'sshd_config'),
      [
        `Port ${port}`,
        'ListenAddress 127.0.0.1',
        `HostKey ${join(base, 'host')}`,
        `AuthorizedKeysFile ${join(base, 'authorized')}`,
        `PidFile ${join(base, 'pid')}`,
        'StrictModes no',
        'UsePAM no',
        '',
      ].join('\n'),
    )
    server = spawn(SSHD, ['-D', '-e', '-f', join(base, 'sshd_config')], { stdio: 'ignore' })
    // `ssh` reads its settings from the account's real home, so a wrapper names ours.
    mkdirSync(join(base, 'bin'))
    const real = spawnSync('sh', ['-c', 'command -v ssh'], { encoding: 'utf8' }).stdout.trim()
    writeFileSync(
      join(base, 'bin', 'ssh'),
      `#!/bin/sh\nexec ${real} -F /dev/null -i ${join(base, 'user')} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR "$@"\n`,
      { mode: 0o755 },
    )
    path = process.env['PATH']
    process.env['PATH'] = `${join(base, 'bin')}:${path}`
    address = `ssh://${userInfo().username}@127.0.0.1:${port}${join(base, 'there')}`
    await listening(port)
  })
  afterAll(() => {
    process.env['PATH'] = path
    server?.kill()
    rmSync(base, { recursive: true, force: true })
  })

  it('sends, runs, streams and stops without an account', async () => {
    const root = join(base, 'project')
    mkdirSync(root)
    writeFileSync(join(root, 'a.txt'), "it's here\n")
    const machine = await openTarget(address, { root, environment: process.env })
    const stop = new AbortController()
    let out = ''
    const run = (command: string, stdout = (_: string): void => {}) =>
      runOnMachine({
        root,
        machine,
        state: join(base, 'state'),
        command,
        folder: '',
        replace: false,
        signal: stop.signal,
        stdout: (chunk) => {
          out += Buffer.from(chunk)
          stdout(out)
        },
        stderr: () => {},
      })
    expect(await run('cat a.txt; exit 3')).toEqual({ kind: 'finished', exitCode: 3 })
    expect(out).toBe("it's here\n")
    writeFileSync(join(root, 'a.txt'), 'edited')
    out = ''
    await run('cat a.txt')
    expect(out).toBe('edited')
    const stopped = run('echo on; sleep 2; echo late > late.txt', () => stop.abort())
    await expect(stopped).rejects.toThrow()
    await sleep(2_500)
    expect(existsSync(join(base, 'there', 'late.txt'))).toBe(false)
  })

  it('explains a machine it cannot reach', async () => {
    const machine = await openTarget(`ssh://127.0.0.1:${await freePort()}/x`, {
      root: base,
      environment: process.env,
    })
    await expect(machine.read(() => [], new AbortController().signal)).rejects.toThrow(
      /Connection refused/u,
    )
  })
})

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })
}

async function listening(port: number): Promise<void> {
  const { connect } = await import('node:net')
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const up = await new Promise<boolean>((resolve) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.destroy()
        resolve(true)
      }).on('error', () => resolve(false))
    })
    if (up) return
    await sleep(50)
  }
  throw new Error('sshd did not start')
}
