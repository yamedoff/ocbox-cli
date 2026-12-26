import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Api } from '../../src/account/api.js'
import { createBox, hoursLeft, restBox, startBox } from '../../src/account/boxes.js'
import { signInWithBrowser, signOut } from '../../src/account/browser-sign-in.js'
import { neverConnected } from '../../src/account/http.js'
import {
  accessToken,
  apiAddress,
  readSignIn,
  requestTokens,
  saveSignIn,
  signInPath,
} from '../../src/account/sign-in.js'
import { INSTALL_LINE, olderThan } from '../../src/account/version.js'
import { hashOf } from '../../src/project/scan.js'
import { openBox, sshConfig } from '../../src/targets/box.js'
import { type Changes, type RunOutcome, UnclearError } from '../../src/targets/contract.js'

interface Call {
  readonly line: string
  readonly token: string
  readonly key: string | undefined
  readonly body: Record<string, unknown>
}
type Answer = readonly [status: number, body: unknown] | 'silence'

let server: Server
let calls: Call[]
let answer: (call: Call) => Answer
let home: string
let environment: Record<string, string>

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-box-')))
  calls = []
  server = createServer((request, response) => {
    let text = ''
    request.on('data', (chunk) => {
      text += chunk
    })
    request.on('end', () => {
      const form = request.headers['content-type'] === 'application/x-www-form-urlencoded'
      const call: Call = {
        line: `${request.method} ${request.url}`,
        token: request.headers.authorization ?? '',
        key: request.headers['idempotency-key'] as string | undefined,
        body: form ? Object.fromEntries(new URLSearchParams(text)) : JSON.parse(text || '{}'),
      }
      calls.push(call)
      const said = answer(call)
      if (said === 'silence') return
      response.writeHead(said[0], { 'content-type': 'application/json', 'retry-after': '0' })
      response.end(JSON.stringify(said[1]))
    })
  })
  await new Promise<void>((resolve) => void server.listen(0, '127.0.0.1', resolve))
  environment = {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: home,
    XDG_STATE_HOME: home,
    OCBOX_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    OCBOX_TOKEN: 'given',
  }
})
afterEach(() => {
  server.closeAllConnections()
  server.close()
  rmSync(home, { recursive: true, force: true })
})

const ended = (exitCode: number, stdout: string, stderr = ''): Answer => [
  202,
  { id: 'exe_1', result: { kind: 'command', exitCode, stdout, stderr, truncated: false } },
]

async function run(
  changes: Partial<Changes> = {},
  options: { folder?: string; signal?: AbortSignal; onOutput?: () => void } = {},
): Promise<{ outcome: RunOutcome; out: string; err: string; applied: number }> {
  const box = await openBox('ses_1', { root: '/project', environment })
  const seen = { out: '', err: '', applied: 0 }
  const outcome = await box.run({
    changes: { write: [], remove: [], ...changes },
    command: 'npm test',
    folder: options.folder ?? '',
    known: true,
    signal: options.signal ?? new AbortController().signal,
    applied: () => {
      seen.applied += 1
    },
    stdout: (chunk) => {
      seen.out += Buffer.from(chunk)
      options.onOutput?.()
    },
    stderr: (chunk) => {
      seen.err += Buffer.from(chunk)
    },
  })
  return { outcome, ...seen }
}
const file = (path: string, base: string | null) => {
  const content = Buffer.from(path)
  return { path, content, hash: hashOf(content), executable: path.endsWith('.sh'), base }
}

describe('a hosted box', () => {
  it('sends small edits and the command in one request', async () => {
    answer = () => ended(3, 'out', 'err')
    const base = 'b'.repeat(64)
    const result = await run(
      { write: [file('a.txt', base), file('b.sh', null), file('c.txt', 'any')] },
      { folder: 'my app' },
    )
    expect(result).toEqual({
      outcome: { kind: 'finished', exitCode: 3 },
      out: 'out',
      err: 'err',
      applied: 1,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      line: 'POST /v1/sessions/ses_1/executions',
      token: 'Bearer given',
      body: {
        command: "cd 'my app' || exit\nnpm test",
        wait: true,
        files: [
          { path: 'a.txt', content: Buffer.from('a.txt').toString('base64'), mode: 420, base },
          { path: 'b.sh', mode: 493, base: null },
          { path: 'c.txt', mode: 420 },
        ],
      },
    })
    const files = calls[0]?.body['files'] as readonly object[] | undefined
    expect(files?.[2]).toBeDefined()
    expect(files?.[2]).not.toHaveProperty('base')
  })

  it('names the files that also changed in the box', async () => {
    answer = () => ended(97, '', 'ocb: the command did not run: box_edited: ["a.txt"]\n')
    const result = await run({ write: [file('a.txt', null)] })
    expect(result).toMatchObject({ outcome: { kind: 'refused', paths: ['a.txt'] }, applied: 0 })
  })

  describe('with more changes than fit beside a command', () => {
    const many = Array.from({ length: 60 }, (_, at) =>
      file(`f${at}.txt`, at === 0 ? null : 'b'.repeat(64)),
    )
    const PUSH = 'POST /v1/sessions/ses_1/source/files'
    const RUN = 'POST /v1/sessions/ses_1/executions'
    const SSH = 'POST /v1/sessions/ses_1/ssh-access'
    const lines = () => calls.map(({ line }) => line)
    const refuse = (status: number, reasonCode: string, more: object = {}): Answer => [
      status,
      { error: { code: 'X', reasonCode, message: 'no', ...more } },
    ]
    const service = (push: () => Answer) => {
      answer = ({ line }) => {
        if (line === PUSH) return push()
        // No box answers SSH here; that it was asked for is what a test looks at.
        return line === SSH ? refuse(500, 'no_ssh') : ended(0, 'ran')
      }
    }
    const taken = (): Answer => [200, { version: 2, state: 'succeeded' }]

    it('sends them again under the same key when no answer came', async () => {
      let lost = 1
      service(() => (lost-- > 0 ? [502, 'not the service'] : taken()))
      const result = await run({ write: many })
      expect(result).toMatchObject({ outcome: { kind: 'finished' }, applied: 1 })
      expect(lines()).toEqual([PUSH, PUSH, RUN])
      expect(calls[1]).toEqual(calls[0])
    })

    it('says so in plain words when no answer comes at all', async () => {
      server.removeAllListeners('request')
      let asked = 0
      server.on('request', (request) => {
        asked += 1
        request.socket.destroy()
      })
      await expect(run({ write: many })).rejects.toThrow(
        new UnclearError(
          'The box did not confirm that it took the files, so the command did not run. Run it again: ocbox then finds out what arrived.',
        ),
      )
      expect(asked).toBe(3)
    })

    it('sends only what changed, then runs the command', async () => {
      service(taken)
      const gone = 'c'.repeat(64)
      const result = await run({
        write: many,
        remove: [
          { path: 'old.txt', base: gone },
          { path: 'any.txt', base: 'any' },
        ],
      })
      expect(result).toMatchObject({
        outcome: { kind: 'finished', exitCode: 0 },
        out: 'ran',
        applied: 1,
      })
      expect(lines()).toEqual([PUSH, RUN])
      const [push, start] = calls
      expect(push?.body['files']).toHaveLength(60)
      expect((push?.body['files'] as unknown[] | undefined)?.slice(0, 2)).toEqual([
        {
          path: 'f0.txt',
          content: Buffer.from('f0.txt').toString('base64'),
          mode: 420,
          base: null,
        },
        {
          path: 'f1.txt',
          content: Buffer.from('f1.txt').toString('base64'),
          mode: 420,
          base: 'b'.repeat(64),
        },
      ])
      expect(push?.body['remove']).toEqual([{ path: 'old.txt', base: gone }, { path: 'any.txt' }])
      expect(start?.body).toEqual({ command: 'npm test', wait: true })
      expect(start?.key).not.toBe(push?.key)
    })

    it('sends a removal this way too, and an executable file with its mode', async () => {
      service(taken)
      await run({ write: [file('b.sh', 'any')], remove: [{ path: 'a', base: 'c'.repeat(64) }] })
      expect(lines()).toEqual([PUSH, RUN])
      expect(calls[0]?.body['files']).toEqual([
        { path: 'b.sh', content: Buffer.from('b.sh').toString('base64'), mode: 493 },
      ])
    })

    it('names the files that also changed in the box, and runs nothing', async () => {
      service(() => refuse(409, 'box_edited', { conflictPaths: ['f1.txt', 'f2.txt'] }))
      expect(await run({ write: many })).toMatchObject({
        outcome: { kind: 'refused', paths: ['f1.txt', 'f2.txt'] },
        applied: 0,
      })
      expect(lines()).toEqual([PUSH])
    })

    it('uses SSH when the box does not take changes, or the service does not know them', async () => {
      for (const said of [
        refuse(409, 'api_source_changes_unavailable'),
        refuse(422, 'api_request_field_invalid'),
        refuse(400, 'api_request_invalid'),
        refuse(422, 'api_source_files_invalid'),
        [413, 'too large'] as const,
      ]) {
        calls = []
        service(() => said)
        await expect(run({ write: many })).rejects.toThrow()
        // Between the two it asks whether this version is still supported.
        expect(lines().filter((line) => line !== 'GET /v1/meta')).toEqual([PUSH, SSH])
      }
    })

    it('uses SSH at once for what is too large for a request', async () => {
      service(taken)
      const large = { ...file('large', null), content: Buffer.alloc(2 * 1024 * 1024 + 1) }
      const lots = Array.from({ length: 201 }, (_, at) => file(`f${at}`, null))
      for (const write of [[large], lots]) {
        calls = []
        await expect(run({ write })).rejects.toThrow()
        expect(lines()).toEqual([SSH])
      }
    })

    it('repeats a push that had no clear answer under the same key', async () => {
      let asked = 0
      service(() => (++asked === 1 ? refuse(503, 'provider_timeout') : taken()))
      expect(await run({ write: many })).toMatchObject({ applied: 1, out: 'ran' })
      expect(lines()).toEqual([PUSH, PUSH, RUN])
      expect(calls[1]?.key).toBe(calls[0]?.key)
    })

    it('says that the box could not take the files', async () => {
      service(() => [200, { version: 2, state: 'failed', reason: 'disk_full' }])
      await expect(run({ write: many })).rejects.toThrow('did not take the files: disk full')
      expect(lines()).toEqual([PUSH])
    })

    it('remembers what arrived when the caller stops meanwhile, and runs nothing', async () => {
      const stop = new AbortController()
      service(() => {
        stop.abort()
        return taken()
      })
      const box = await openBox('ses_1', { root: '/project', environment })
      let applied = 0
      const ran = box.run({
        changes: { write: many, remove: [] },
        command: 'npm test',
        folder: '',
        known: true,
        signal: stop.signal,
        applied: () => {
          applied += 1
        },
        stdout: () => {},
        stderr: () => {},
      })
      await expect(ran).rejects.toThrow()
      expect(applied).toBe(1)
      expect(lines()).toEqual([PUSH])
    })
  })

  it('starts a stopped box and runs then', async () => {
    let running = false
    answer = ({ line }) => {
      if (line === 'POST /v1/sessions/ses_1/start') {
        running = true
        return [202, {}]
      }
      if (line === 'GET /v1/sessions/ses_1')
        return [200, { normalizedState: running ? 'running' : 'stopped' }]
      if (running) return ended(0, 'ran')
      return [409, { error: { code: 'X', reasonCode: 'box_stopped', message: 'stopped' } }]
    }
    expect(await run()).toMatchObject({ outcome: { kind: 'finished', exitCode: 0 }, out: 'ran' })
  })

  it('passes on an exit code of 97 that is the command’s own', async () => {
    answer = () => ended(97, '', 'mine')
    expect((await run()).outcome).toEqual({ kind: 'finished', exitCode: 97 })
  })

  it('shows the output of a longer command while it runs', async () => {
    let pages = 0
    answer = ({ line }) => {
      if (line.startsWith('POST')) return [202, { id: 'exe_1' }]
      if (line.endsWith('/result'))
        return [200, { kind: 'command', exitCode: 0, stdout: 'all', stderr: '', truncated: false }]
      if (!line.includes('/events')) return [200, { id: 'exe_1' }]
      pages += 1
      const all = [
        { sequence: 1, kind: 'started', message: '' },
        { sequence: 2, kind: 'stdout', message: 'one\n' },
        { sequence: 3, kind: 'stdout', message: 'two\n' },
        { sequence: 4, kind: 'completed', message: '' },
      ]
      return [200, { data: all.slice(0, pages * 2), nextCursor: null }]
    }
    expect(await run()).toEqual({
      outcome: { kind: 'finished', exitCode: 0 },
      out: 'one\ntwo\n',
      err: '',
      applied: 1,
    })
  })

  it('stops the command in the box when the caller stops', async () => {
    const stop = new AbortController()
    answer = ({ line }) => {
      if (line === 'POST /v1/sessions/ses_1/executions') return [202, { id: 'exe_1' }]
      if (line.includes('/events'))
        return [200, { data: [{ sequence: 1, kind: 'stdout', message: 'on' }], nextCursor: null }]
      return [200, {}]
    }
    await expect(run({}, { signal: stop.signal, onOutput: () => stop.abort() })).rejects.toThrow()
    expect(calls.at(-1)?.line).toBe('POST /v1/executions/exe_1/cancel')
  })

  it('stops a command whose start was not answered yet', async () => {
    const stop = new AbortController()
    answer = ({ line, body }) => {
      if (line.endsWith('/cancel')) return [200, {}]
      if (body['wait'] !== true) return [202, { id: 'exe_1' }]
      stop.abort()
      return 'silence'
    }
    await expect(run({}, { signal: stop.signal })).rejects.toThrow()
    expect(calls.map(({ line }) => line)).toEqual([
      'POST /v1/sessions/ses_1/executions',
      'POST /v1/sessions/ses_1/executions',
      'POST /v1/executions/exe_1/cancel',
    ])
    expect(calls[1]?.key).toBe(calls[0]?.key)
  })

  it('keeps the SSH token out of the arguments and refuses one that could add settings', () => {
    const access = { host: 'h', port: 22, user: 'u', token: 't' }
    expect(sshConfig(access)).toContain('User u#t\n')
    expect(() => sshConfig({ ...access, token: 't\nProxyCommand x' })).toThrow()
  })
})

describe('boxes', () => {
  it('creates one in the project of that name, and waits until it runs', async () => {
    let asked = 0
    answer = ({ line, body }) => {
      if (line.startsWith('GET /v1/projects'))
        return line.includes('cursor=next')
          ? [200, { data: [{ id: 'prj_2', name: 'app' }], nextCursor: null }]
          : [200, { data: [{ id: 'prj_1', name: 'other' }], nextCursor: 'next' }]
      if (line === 'POST /v1/projects/prj_2/sessions') {
        expect(body).toEqual({ requestedSpec: { sizeId: 'small' } })
        return [202, { session: { id: 'ses_9' } }]
      }
      asked += 1
      return [200, { normalizedState: asked === 1 ? 'provisioning' : 'running' }]
    }
    const made = createBox(new Api(environment), { project: 'app', spec: { sizeId: 'small' } })
    expect(await made).toBe('ses_9')
  })

  it.each([
    ['stop', 'stopping', 'stopped'],
    ['pause', 'pausing', 'paused'],
  ] as const)('waits until a %s is done', async (how, going, done) => {
    const states = ['running', going, going, done]
    answer = ({ line }) =>
      line.startsWith('POST') ? [202, {}] : [200, { normalizedState: states.shift() }]
    await restBox(new Api(environment), 'ses_1', how)
    expect(calls[0]?.line).toBe(`POST /v1/sessions/ses_1/${how}`)
    expect(states).toEqual([])
  })

  it.each([
    [
      { hoursLeft: 180.5, hoursUntil: '2027-01-15T09:00:00.000Z' },
      '180.5 hours left until 15 January',
    ],
    [{ hoursLeft: 1, hoursUntil: null }, '1 hour left'],
    [{ hoursLeft: null, hoursUntil: null }, undefined],
    [{}, undefined],
  ])('tells the hours left on the plan: %o', async (billing, said) => {
    answer = () => [200, billing]
    expect(await hoursLeft(new Api(environment))).toBe(said)
    expect(calls[0]?.line).toBe('GET /v1/billing')
  })

  it('says so when a pause did not work and the box runs on', async () => {
    const states = ['pausing', 'running']
    answer = ({ line }) =>
      line.startsWith('POST') ? [202, {}] : [200, { normalizedState: states.shift() }]
    await expect(restBox(new Api(environment), 'ses_1', 'pause')).rejects.toThrow(
      'The box did not pause; it is running now.',
    )
  })

  it('repeats why a box cannot pause', async () => {
    answer = () => [
      409,
      { error: { code: 'X', reasonCode: 'api_box_cannot_pause', message: 'It cannot pause.' } },
    ]
    await expect(restBox(new Api(environment), 'ses_1', 'pause')).rejects.toThrow(
      'It cannot pause.',
    )
  })

  it.each(['stopping', 'stopped', 'pausing', 'paused'])(
    'starts a box that is %s',
    async (state) => {
      const states = [state, 'running']
      answer = ({ line }) =>
        line.startsWith('POST') ? [202, {}] : [200, { normalizedState: states.shift() }]
      await startBox(new Api(environment), 'ses_1')
      expect(calls.map(({ line }) => line)).toContain('POST /v1/sessions/ses_1/start')
    },
  )

  it('says why one could not be made', async () => {
    answer = ({ line }) => {
      if (line.startsWith('GET /v1/projects')) return [200, { data: [], nextCursor: null }]
      if (line === 'POST /v1/projects') return [201, { id: 'prj_1' }]
      if (line.startsWith('POST')) return [202, { session: { id: 'ses_9' } }]
      return [200, { normalizedState: 'failed', failure: { message: 'No room left.' } }]
    }
    await expect(createBox(new Api(environment), { project: 'app', spec: {} })).rejects.toThrow(
      'No room left.',
    )
  })
})

describe('signing in with the browser', () => {
  const options = { signal: new AbortController().signal, open: false }
  beforeEach(() => {
    environment['OCBOX_TOKEN'] = ''
    answer = ({ line }) =>
      line === 'POST /v1/auth/oauth2/token'
        ? [200, { access_token: 'token', refresh_token: 'refresh', expires_in: 900 }]
        : [200, {}]
  })

  it('exchanges the code that comes back, with the secret only it knows', async () => {
    let shown = new URL('http://none')
    let status = 0
    let page: Promise<string> | undefined
    await signInWithBrowser(environment, {
      ...options,
      show: (url) => {
        shown = new URL(url)
        const back = shown.searchParams.get('redirect_uri')
        const state = shown.searchParams.get('state')
        // A page that guesses the address but not the state changes nothing.
        page = fetch(`${back}?code=evil&state=wrong`)
          .then(async (response) => {
            status = response.status
            expect(await response.text()).toContain('Not this one')
            return fetch(`${back}?code=good&state=${state}`)
          })
          .then((response) => {
            // The page may load nothing: this program stops as soon as it is shown.
            expect(response.headers.get('content-security-policy')).toContain("default-src 'none'")
            return response.text()
          })
      },
    })
    expect(status).toBe(400)
    expect(await page).toContain('You’re in')
    expect(calls[0]?.body).toMatchObject({ grant_type: 'authorization_code', code: 'good' })
    const secret = calls[0]?.body['code_verifier'] as string
    expect(createHash('sha256').update(secret).digest('base64url')).toBe(
      shown.searchParams.get('code_challenge'),
    )
    expect(await accessToken(environment)).toBe('token')

    expect(await signOut(environment)).toBe(true)
    expect(calls.at(-1)).toMatchObject({
      line: 'POST /v1/auth/oauth2/revoke',
      body: { token: 'refresh' },
    })
    await expect(accessToken(environment)).rejects.toThrow('not signed in')
    expect(await signOut(environment)).toBe(false)
  })

  it('stops when the browser says no', async () => {
    let page: Promise<string> | undefined
    const refused = signInWithBrowser(environment, {
      ...options,
      show: (url) => {
        const asked = new URL(url).searchParams
        page = fetch(
          `${asked.get('redirect_uri')}?error=access_denied&state=${asked.get('state')}`,
        ).then((response) => response.text())
      },
    })
    await expect(refused).rejects.toThrow('refused in the browser')
    expect(await page).toContain('Not signed in')
    expect(readSignIn(environment)).toBeUndefined()
  })
})

describe('the account', () => {
  it('tries again when the service is busy, with the same key', async () => {
    answer = () => (calls.length < 3 ? [503, {}] : [200, { ok: true }])
    expect(await new Api(environment).call('POST', 'x')).toEqual({ ok: true })
    expect(new Set(calls.map(({ key }) => key)).size).toBe(1)
  })

  it('repeats what the service says about a refusal', async () => {
    answer = () => [
      409,
      { error: { code: 'CONFLICT', message: 'The box is stopped.', nextStep: 'Start it.' } },
    ]
    await expect(new Api(environment).call('GET', 'x')).rejects.toThrow(
      'The box is stopped. Start it.',
    )
  })

  it('says how to update when this version is too old, for a call and for a sign-in', async () => {
    let minimum = '99.0.0'
    answer = ({ line }) =>
      line === 'GET /v1/meta'
        ? [200, { minCliVersion: minimum }]
        : [400, { error: { code: 'INVALID', message: 'Unknown field.' } }]
    const call = () => new Api(environment).call('POST', 'x')
    const old = `needs 99.0.0 or newer. Update it with:\n  ${INSTALL_LINE}`
    await expect(call()).rejects.toThrow(old)
    await expect(requestTokens(apiAddress(environment), {})).rejects.toThrow(old)
    minimum = '0.0.1'
    await expect(call()).rejects.toThrow('Unknown field.')
    expect(await requestTokens(apiAddress(environment), {})).toBeUndefined()
    expect(readFileSync('README.md', 'utf8')).toContain(`\n${INSTALL_LINE}\n`)
  })

  it('compares versions by number', () => {
    expect(olderThan('0.9.9', '0.10.0')).toBe(true)
    expect(olderThan('1.0.0', '0.10.0')).toBe(false)
    expect(olderThan('0.1.2', '0.1.2')).toBe(false)
    expect(olderThan('0.1.2', 'soon')).toBe(false)
  })

  describe('with a saved sign-in', () => {
    const save = (expiresAt: number): void =>
      saveSignIn(environment, {
        api: apiAddress(environment).href,
        accessToken: 'old',
        refreshToken: 'refresh-1',
        expiresAt,
      })
    beforeEach(() => {
      environment['OCBOX_TOKEN'] = ''
      answer = ({ line, token }) => {
        if (line === 'POST /v1/auth/oauth2/token')
          return [200, { access_token: 'new', refresh_token: 'refresh-2', expires_in: 3600 }]
        return token === 'Bearer new' ? [200, {}] : [401, {}]
      }
    })

    it('renews it once when several commands need it', async () => {
      save(Date.now() - 1)
      const tokens = await Promise.all([1, 2, 3].map(() => accessToken(environment)))
      expect(tokens).toEqual(['new', 'new', 'new'])
      expect(calls.map(({ body }) => body)).toEqual([
        { client_id: 'ocb_cli', grant_type: 'refresh_token', refresh_token: 'refresh-1' },
      ])
      expect(readSignIn(environment)?.refreshToken).toBe('refresh-2')
      if (process.platform !== 'win32')
        expect(statSync(signInPath(environment)).mode & 0o777).toBe(0o600)
    })

    it('renews it when the service refuses it early', async () => {
      save(Date.now() + 3_600_000)
      await new Api(environment).call('GET', 'x')
      expect(calls.map(({ token }) => token)).toEqual(['Bearer old', '', 'Bearer new'])
    })

    it('never sends it to another service', async () => {
      save(Date.now() + 3_600_000)
      await expect(
        accessToken({ ...environment, OCBOX_API_URL: 'https://other.example' }),
      ).rejects.toThrow('ocbox login')
    })

    it('asks for a new one when it has ended or is damaged', async () => {
      save(Date.now() - 1)
      answer = () => [400, { error: 'invalid_grant' }]
      await expect(accessToken(environment)).rejects.toThrow('Your sign-in has ended')
      writeFileSync(signInPath(environment), '{')
      await expect(accessToken(environment)).rejects.toThrow('not signed in')
      expect(readFileSync(signInPath(environment), 'utf8')).toBe('{')
    })
  })

  it.each(['127.0.0.1', 'localhost'])('tries once more when %s did not connect', async (host) => {
    const { port } = server.address() as AddressInfo
    const api = new Api({ ...environment, OCBOX_API_URL: `http://${host}:${port}` })
    answer = () => [200, { ok: true }]
    await new Promise((resolve) => server.close(resolve))
    await expect(api.call('GET', 'x')).rejects.toThrow(
      `Could not connect to ${host}:${port}. Check your network and try again.`,
    )
    const late = setTimeout(() => server.listen(port, '127.0.0.1'), 100)
    await expect(api.call('GET', 'x')).resolves.toEqual({ ok: true })
    clearTimeout(late)
    expect(calls).toHaveLength(1)
  })

  it('tells a connection that failed at every address from one that broke later', () => {
    const failed = (syscall: string) => Object.assign(new Error('ETIMEDOUT'), { syscall })
    expect(neverConnected(new AggregateError([failed('connect'), failed('connect')]))).toBe(true)
    expect(neverConnected(failed('getaddrinfo'))).toBe(true)
    expect(neverConnected(failed('read'))).toBe(false)
  })

  it('sends a token only over https', () => {
    expect(() => apiAddress({ OCBOX_API_URL: 'http://example.com' })).toThrow('https')
    expect(apiAddress({ OCBOX_API_URL: 'https://example.com/sub/v1/' }).href).toBe(
      'https://example.com/sub/v1/',
    )
  })
})
