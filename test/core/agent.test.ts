import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

/** The subscription's proxy, reduced to what `ocbox` needs from it. */
const PROXY = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
const config = fs.readFileSync(process.argv[3], 'utf8')
const auth = JSON.parse(/auth-dir: (.*)/.exec(config)[1])
const login = /--(\\w+)-login/.exec(process.argv[4] || '')
if (login) { console.log('signing in'); fs.writeFileSync(path.join(auth, login[1] + '-me.json'), '{}'); process.exit(0) }
const key = /- (".*")/.exec(config)[1]
require('node:http').createServer((ask, answer) => {
  if (ask.url === '/healthz') return answer.end('{"status":"ok"}')
  answer.end(ask.headers.authorization === 'Bearer ' + JSON.parse(key) ? 'model says hi' : 'bad key')
}).listen(Number(/port: (\\d+)/.exec(config)[1]), '127.0.0.1')
`

/** An agent that asks the model once, edits a file, and shows how it was called. */
const AGENT = `#!${process.execPath}
const [base, key] = process.argv[1].endsWith('claude')
  ? [process.env.ANTHROPIC_BASE_URL + '/v1', process.env.ANTHROPIC_AUTH_TOKEN]
  : [/base_url = "(.*?)"/.exec(process.argv.join(' '))[1], process.env.OCBOX_KEY]
fetch(base + '/messages', { method: 'POST', body: 'hi', headers: { authorization: 'Bearer ' + key } })
  .then((answer) => answer.text())
  .then((text) => {
    require('node:fs').writeFileSync('made.txt', text)
    console.log(JSON.stringify({ text, args: process.argv.slice(2), given: require('node:fs').readFileSync('a.txt', 'utf8') }))
    process.exitCode = 5
  })
`

describe.skipIf(process.platform === 'win32')('an agent on the machine', () => {
  let base: string
  let project: string
  let state: string
  const program = (path: string, content: string): void => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content, { mode: 0o755 })
  }
  const ocbox = (...args: string[]) =>
    spawnSync(process.execPath, [resolve('dist/index.js'), ...args], {
      cwd: project,
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        ...process.env,
        HOME: join(base, 'home'),
        XDG_STATE_HOME: state,
        PATH: `${join(base, 'bin')}:${process.env['PATH']}`,
        OCBOX_ON: 'ssh:me@example.com',
      },
    })

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-agent-')))
    project = join(base, 'project')
    state = join(base, 'state')
    mkdirSync(join(project, '.git'), { recursive: true })
    writeFileSync(join(project, 'a.txt'), 'mine')
    program(
      join(base, 'bin', 'ssh'),
      `#!/bin/sh\nfor line; do :; done\nHOME='${base}/there' exec sh -c "$line"\n`,
    )
    mkdirSync(join(base, 'there'))
    // What some machines do: a login forgets where Node is.
    for (const name of ['.profile', '.bash_profile', '.zprofile'])
      writeFileSync(join(base, 'there', name), 'PATH=/usr/bin:/bin\n')
    for (const name of ['claude', 'codex'])
      program(join(base, 'there', '.local', 'bin', name), AGENT)
  })
  afterEach(() => rmSync(base, { recursive: true, force: true }))

  const installProxy = (): string => {
    const folder = join(
      process.platform === 'darwin' ? join(base, 'home', 'Library', 'Application Support') : state,
      process.platform === 'darwin' ? 'OpenCloudBox' : 'ocbox',
      'agent-proxy',
    )
    program(
      join(folder, 'releases', '8.1.23', `${process.platform}-${process.arch}`, 'cli-proxy-api'),
      PROXY,
    )
    return folder
  }

  it.each(['claude', 'codex'])(
    '%s works there with the subscription from here',
    (name) => {
      const folder = installProxy()
      const first = ocbox(name, '-p', "it's a task")
      expect(first.stderr).toBe('')
      expect(first.status).toBe(5)
      const [said = '', shown = ''] = first.stdout.trim().split('\n')
      expect(said).toBe('signing in')
      const { text, args, given } = JSON.parse(shown)
      expect([text, given, args.slice(-2)]).toEqual([
        'model says hi',
        'mine',
        ['-p', "it's a task"],
      ])

      // Signed in now, nothing left running or lying around, and the work can be fetched.
      expect(ocbox(name, '-p', 'again').stdout).not.toContain('signing in')
      expect(readdirSync(folder).sort()).toEqual(['auth', 'releases'])
      expect(
        existsSync(join(base, 'there', '.ocbox', 'agent'))
          ? readdirSync(join(base, 'there', '.ocbox', 'agent'))
          : [],
      ).toEqual([])
      expect(ocbox('pull').stdout).toBe('made.txt\n')
      expect(readFileSync(join(project, 'made.txt'), 'utf8')).toBe('model says hi')
    },
    40_000,
  )

  it('opens a shell or runs one line in the project there, without sending files', () => {
    const { stdout, status } = ocbox('ssh', 'pwd; ls | wc -l; exit 3')
    expect(status).toBe(3)
    expect(stdout).toMatch(/\/there\/ocbox\/project-[0-9a-f]{8}\n\s*0\n$/u)
    expect(ocbox('ssh', 'printf', '%s.', 'a b', 'c').stdout).toBe('a b.c.')
  })
})
