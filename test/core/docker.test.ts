import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pullFromMachine } from '../../src/project/pull.js'
import { runOnMachine } from '../../src/project/run.js'
import { openTarget } from '../../src/targets/open.js'

/** Needs a Docker that runs Linux containers, which the Linux test machines have. */
const docker =
  spawnSync('docker', ['info', '--format', '{{.OSType}}'], { encoding: 'utf8' }).stdout?.trim() ===
  'linux'

it('refuses what is not a container name', async () => {
  for (const address of ['docker:-x', 'docker:a b', 'docker:a:b'])
    await expect(openTarget(address, { root: '/x', environment: {} })).rejects.toThrow('container')
})

describe.skipIf(!docker)('a Docker container', () => {
  const name = `ocbox-test-${process.pid}`
  let base: string

  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-docker-')))
    const started = spawnSync(
      'docker',
      ['run', '-d', '--rm', '--init', '--name', name, 'alpine:3', 'sleep', '600'],
      { encoding: 'utf8' },
    )
    if (started.status !== 0) throw new Error(started.stderr)
  }, 120_000)
  afterAll(() => {
    spawnSync('docker', ['rm', '-f', name])
    rmSync(base, { recursive: true, force: true })
  })

  it('runs and pulls like any other machine', async () => {
    const root = join(base, 'project')
    spawnSync('mkdir', [root])
    writeFileSync(join(root, 'a.txt'), 'one\n')
    const machine = await openTarget(`docker:${name}`, { root, environment: process.env })
    const stop = new AbortController()
    let out = ''
    const run = (command: string, onOutput = (): void => {}) =>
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
          onOutput()
        },
        stderr: () => {},
      })
    expect(await run('cat a.txt; echo two > b.txt; exit 4')).toEqual({
      kind: 'finished',
      exitCode: 4,
    })
    expect(out).toBe('one\n')
    expect(
      await pullFromMachine({
        root,
        machine,
        state: join(base, 'state'),
        replace: false,
        signal: stop.signal,
      }),
    ).toMatchObject({ written: ['b.txt'], conflicts: [] })
    await expect(run('echo on; sleep 300', () => stop.abort())).rejects.toThrow()
    const left = spawnSync('docker', ['exec', name, 'ps'], { encoding: 'utf8' }).stdout
    expect(left).not.toContain('sleep 300')
  })
})
