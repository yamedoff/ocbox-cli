import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  authenticatedSessionFromStatus,
  authLogoutView,
  cliErrorLine,
  formatCliFailure,
  parseExecOutput,
  parseResultEnvelope,
  runStagingJourney,
  selfTest,
  smallestSize,
  windowsCommandLine,
} from './staging-smoke.mjs'

const timestamp = '2026-01-01T00:00:00.000Z'

// The CLI's own stderr output for `ocbox project list --json` without a login:
// one pretty-printed envelope across many lines (src/output/writer.ts).
const capturedAuthErrorEnvelope = `{
  "data": {
    "code": "AUTH_REQUIRED",
    "message": "Authentication is required; run \`ocbox auth login\`",
    "requestId": "141fbdf4-22c4-4248-b60d-5b57bdb0b093",
    "retryable": false
  },
  "kind": "error",
  "name": "error",
  "schemaVersion": 1,
  "timestamp": "2026-11-23T15:49:40.887Z"
}
`

function errorEnvelope(code, message) {
  return {
    schemaVersion: 1,
    kind: 'error',
    name: 'error',
    timestamp,
    data: { code, message, requestId: 'req-smoke' },
  }
}

function resultEnvelope(name, data) {
  return { schemaVersion: 1, kind: 'result', name, timestamp, data }
}

function jsonLines(values) {
  return `${values.map((value) => JSON.stringify(value)).join('\n')}\n`
}

test('smallestSize picks the lowest cpu, then memory and disk, and sorts missing measures last', () => {
  const sizes = [
    { id: 'large', cpuMillicores: 4000, memoryBytes: 8192, diskBytes: 102_400 },
    { id: 'medium', cpuMillicores: 2000, memoryBytes: 4096, diskBytes: 51_200 },
    { id: 'small', cpuMillicores: 1000, memoryBytes: 2048, diskBytes: 10_240 },
  ]
  assert.equal(smallestSize(sizes).id, 'small')

  const cpuTie = [
    { id: 'more-memory', cpuMillicores: 1000, memoryBytes: 4096, diskBytes: 10 },
    { id: 'less-memory', cpuMillicores: 1000, memoryBytes: 2048, diskBytes: 20 },
  ]
  assert.equal(smallestSize(cpuTie).id, 'less-memory')

  const memoryTie = [
    { id: 'bigger-disk', cpuMillicores: 1000, memoryBytes: 2048, diskBytes: 30 },
    { id: 'smaller-disk', cpuMillicores: 1000, memoryBytes: 2048, diskBytes: 20 },
  ]
  assert.equal(smallestSize(memoryTie).id, 'smaller-disk')

  const missingCpu = [
    { id: 'no-cpu', memoryBytes: 1, diskBytes: 1 },
    { id: 'has-cpu', cpuMillicores: 5000, memoryBytes: 1, diskBytes: 1 },
  ]
  assert.equal(smallestSize(missingCpu).id, 'has-cpu')

  const missingMemory = [
    { id: 'no-memory', cpuMillicores: 1000, diskBytes: 1 },
    { id: 'has-memory', cpuMillicores: 1000, memoryBytes: 4096, diskBytes: 1 },
  ]
  assert.equal(smallestSize(missingMemory).id, 'has-memory')

  const missingDisk = [
    { id: 'no-disk', cpuMillicores: 1000, memoryBytes: 2048 },
    { id: 'has-disk', cpuMillicores: 1000, memoryBytes: 2048, diskBytes: 1024 },
  ]
  assert.equal(smallestSize(missingDisk).id, 'has-disk')
})

test('smallestSize throws when the size list is empty', () => {
  assert.throws(() => smallestSize([]), /ocbox sizes returned no sizes/)
  assert.throws(() => smallestSize(), /ocbox sizes returned no sizes/)
})

test('formatCliFailure names the command, exit code and only the CLI error line', () => {
  const message = formatCliFailure('start', {
    status: 7,
    stderr: jsonLines([errorEnvelope('INVALID_SPEC', 'fake start needs a size')]),
    stdout: jsonLines([resultEnvelope('session.started', { session: { id: 'session-smoke' } })]),
    timedOut: false,
  })
  assert.equal(
    message,
    'ocbox start failed with exit code 7: INVALID_SPEC: fake start needs a size',
  )
  assert.ok(!message.includes('req-smoke'))
  assert.ok(!message.includes('schemaVersion'))
  assert.ok(!message.includes('session-smoke'))
  assert.ok(!message.includes('{'))

  assert.equal(
    formatCliFailure('exec', { status: null, stderr: '', stdout: '', timedOut: true }),
    'ocbox exec failed with exit code none (timed out): the CLI printed no error line',
  )
})

test('windowsCommandLine keeps a bare command name unquoted so a .cmd shim finds itself', () => {
  assert.equal(windowsCommandLine('ocbox', ['sizes', '--json']), '"ocbox sizes --json"')
  assert.equal(
    windowsCommandLine('ocbox', ['exec', '--jsonl', '--', 'echo', 'ocb-smoke-selftest']),
    '"ocbox exec --jsonl -- echo ocb-smoke-selftest"',
  )
  assert.equal(
    windowsCommandLine('C:\\Users\\smoke\\ocbox.cmd', ['destroy', '--yes', '--json']),
    '"C:\\Users\\smoke\\ocbox.cmd destroy --yes --json"',
  )
  assert.equal(
    windowsCommandLine('C:\\Program Files\\ocbox\\ocbox.cmd', ['sizes']),
    '""C:\\Program Files\\ocbox\\ocbox.cmd" sizes"',
  )
})

test('cliErrorLine falls back to the last human stderr line and prefers JSON errors', () => {
  assert.equal(cliErrorLine('warning: retrying\n\nlast human line\n\n', ''), 'last human line')

  const stderr = `human context\n${jsonLines([errorEnvelope('AUTH_FAILED', 'token rejected')])}`
  assert.equal(cliErrorLine(stderr, ''), 'AUTH_FAILED: token rejected')

  const stdout = jsonLines([errorEnvelope('QUOTA_EXCEEDED', 'no capacity')])
  assert.equal(cliErrorLine('human context\n', stdout), 'QUOTA_EXCEEDED: no capacity')

  const completed = jsonLines([
    { schemaVersion: 1, kind: 'event', event: 'completed', result: { exitCode: 9 } },
  ])
  assert.equal(cliErrorLine('', completed), 'remote command exited with code 9')
})

test('parseResultEnvelope returns the named result data and throws on errors or missing results', () => {
  const stdout = jsonLines([
    { schemaVersion: 1, kind: 'event', event: 'progress', timestamp },
    resultEnvelope('sizes.listed', { sizes: [{ id: 'size-small' }] }),
    resultEnvelope('session.started', { session: { id: 'session-smoke' } }),
  ])
  assert.deepEqual(parseResultEnvelope(stdout, 'sizes.listed'), {
    sizes: [{ id: 'size-small' }],
  })
  assert.deepEqual(parseResultEnvelope(stdout, 'session.started'), {
    session: { id: 'session-smoke' },
  })

  const errorStdout = jsonLines([errorEnvelope('NOT_FOUND', 'no such session')])
  assert.throws(
    () => parseResultEnvelope(errorStdout, 'session.started'),
    /NOT_FOUND: no such session/,
  )
  assert.throws(
    () => parseResultEnvelope(stdout, 'session.destroyed'),
    /ocbox did not print a session\.destroyed result/,
  )
})

test('parseResultEnvelope reads the pretty-printed envelope the CLI prints for --json', () => {
  const stdout = `${JSON.stringify(
    {
      schemaVersion: 1,
      kind: 'result',
      name: 'sizes.listed',
      timestamp,
      data: { sizes: [{ id: 'size-small', cpuMillicores: 1000 }] },
    },
    null,
    2,
  )}\n`
  assert.deepEqual(parseResultEnvelope(stdout, 'sizes.listed'), {
    sizes: [{ id: 'size-small', cpuMillicores: 1000 }],
  })
})

test('parseResultEnvelope reads the compact JSONL envelope the CLI prints for --jsonl', () => {
  const stdout = jsonLines([
    resultEnvelope('sizes.listed', { sizes: [{ id: 'size-small', cpuMillicores: 1000 }] }),
  ])
  assert.deepEqual(parseResultEnvelope(stdout, 'sizes.listed'), {
    sizes: [{ id: 'size-small', cpuMillicores: 1000 }],
  })
})

test('cliErrorLine reads the pretty-printed error envelope the CLI writes to stderr', () => {
  const line = cliErrorLine(capturedAuthErrorEnvelope, '')
  assert.equal(line, 'AUTH_REQUIRED: Authentication is required; run `ocbox auth login`')
  assert.notEqual(line, '}')
})

test('formatCliFailure reports the pretty-printed stderr envelope without JSON braces', () => {
  const message = formatCliFailure('start', {
    status: 1,
    stderr: capturedAuthErrorEnvelope,
    stdout: '',
    timedOut: false,
  })
  assert.equal(
    message,
    'ocbox start failed with exit code 1: AUTH_REQUIRED: Authentication is required; run `ocbox auth login`',
  )
  assert.ok(!message.includes('{'))
  assert.ok(!message.includes('}'))
})

test('parseExecOutput decodes base64 stdout events and reads the final exit code', () => {
  const stdout = jsonLines([
    {
      schemaVersion: 1,
      kind: 'event',
      event: 'stdout',
      encoding: 'base64',
      data: Buffer.from('first line\n').toString('base64'),
    },
    {
      schemaVersion: 1,
      kind: 'event',
      event: 'stdout',
      encoding: 'base64',
      data: Buffer.from('second line\n').toString('base64'),
    },
    { schemaVersion: 1, kind: 'event', event: 'completed', result: { exitCode: 0 } },
    { schemaVersion: 1, kind: 'result', result: { exitCode: 3 } },
  ])
  assert.deepEqual(parseExecOutput(stdout), {
    output: 'first line\nsecond line\n',
    exitCode: 3,
    error: null,
  })
})

test('parseExecOutput reads the compact JSONL execution stream the CLI prints for exec --jsonl', () => {
  const stdout = jsonLines([
    {
      schemaVersion: 1,
      kind: 'event',
      outcome: null,
      event: 'started',
      type: 'started',
      executionId: 'exec-smoke',
      sequence: 0,
      timestamp,
    },
    {
      schemaVersion: 1,
      kind: 'event',
      outcome: null,
      event: 'stdout',
      executionId: 'exec-smoke',
      sequence: 1,
      timestamp,
      encoding: 'base64',
      data: Buffer.from('ocb-smoke-selftest\n').toString('base64'),
    },
    {
      schemaVersion: 1,
      kind: 'event',
      outcome: 'remote_result',
      event: 'completed',
      executionId: 'exec-smoke',
      sequence: 2,
      timestamp,
      result: {
        exitCode: 0,
        signal: null,
        startedAt: timestamp,
        completedAt: timestamp,
      },
    },
  ])
  assert.deepEqual(parseExecOutput(stdout), {
    output: 'ocb-smoke-selftest\n',
    exitCode: 0,
    error: null,
  })
})

test('cliErrorLine reports the exit code of a non-zero completed event in the exec stream', () => {
  const stdout = jsonLines([
    {
      schemaVersion: 1,
      kind: 'event',
      outcome: 'remote_result',
      event: 'completed',
      executionId: 'exec-smoke',
      sequence: 1,
      timestamp,
      result: {
        exitCode: 7,
        signal: null,
        startedAt: timestamp,
        completedAt: timestamp,
      },
    },
  ])
  assert.equal(cliErrorLine('', stdout), 'remote command exited with code 7')
})

test('parseExecOutput reports an infrastructure error message', () => {
  const stdout = jsonLines([
    {
      schemaVersion: 1,
      kind: 'event',
      event: 'stdout',
      encoding: 'base64',
      data: Buffer.from('partial output').toString('base64'),
    },
    {
      schemaVersion: 1,
      kind: 'result',
      outcome: 'infrastructure_error',
      error: { code: 'SANDBOX_UNAVAILABLE', message: 'no sandbox' },
    },
  ])
  assert.deepEqual(parseExecOutput(stdout), {
    output: 'partial output',
    exitCode: null,
    error: 'SANDBOX_UNAVAILABLE: no sandbox',
  })
})

// The exact data `ocbox auth status --verify --json` prints for the seeded
// staging credential (src/auth/service.ts AuthStatusView; redaction masks the
// "token" field), pretty-printed the way --json writes it.
const verifiedStatus = {
  accessTokenExpiresAt: '[REDACTED]',
  expired: false,
  expiresAt: null,
  issuer: 'https://staging.example.test',
  loggedIn: true,
  scopes: ['source:read', 'product:read', 'product:edit', 'product:run', 'offline_access'],
}

function prettyResult(name, data) {
  return `${JSON.stringify(resultEnvelope(name, data), null, 2)}\n`
}

test('authenticatedSessionFromStatus accepts the verified envelope and canonicalizes the issuer', () => {
  assert.deepEqual(
    authenticatedSessionFromStatus(verifiedStatus, 'https://staging.example.test'),
    verifiedStatus,
  )
  // normalizeIssuer strips a trailing slash and a pinned /v1; a subpath stays.
  assert.doesNotThrow(() =>
    authenticatedSessionFromStatus(verifiedStatus, 'https://staging.example.test/'),
  )
  assert.doesNotThrow(() =>
    authenticatedSessionFromStatus(verifiedStatus, 'https://staging.example.test/v1'),
  )
  assert.doesNotThrow(() =>
    authenticatedSessionFromStatus(
      { ...verifiedStatus, issuer: 'https://staging.example.test/deploy/v1' },
      'https://staging.example.test/deploy',
    ),
  )
})

test('authenticatedSessionFromStatus refuses every state that is not a usable session', () => {
  assert.throws(
    () =>
      authenticatedSessionFromStatus(
        { ...verifiedStatus, loggedIn: false, issuer: null, scopes: [] },
        'https://staging.example.test',
      ),
    /did not prove a signed-in session/,
  )
  assert.throws(
    () =>
      authenticatedSessionFromStatus(
        {
          ...verifiedStatus,
          loggedIn: false,
          expired: true,
          reasonCode: 'cli_auth_refresh_missing',
        },
        'https://staging.example.test',
      ),
    /reported an expired credential/,
  )
  assert.throws(
    () =>
      authenticatedSessionFromStatus(
        { ...verifiedStatus, scopes: [] },
        'https://staging.example.test',
      ),
    /did not report the session scopes/,
  )
  assert.throws(
    () =>
      authenticatedSessionFromStatus(
        { ...verifiedStatus, issuer: 'https://other.example.test' },
        'https://staging.example.test',
      ),
    /not bound to the configured hosted API/,
  )
  assert.throws(
    () =>
      authenticatedSessionFromStatus(
        { ...verifiedStatus, issuer: null },
        'https://staging.example.test',
      ),
    /not bound to the configured hosted API/,
  )
  assert.throws(
    () => authenticatedSessionFromStatus(null, 'https://staging.example.test'),
    /status object/,
  )
  assert.throws(
    () => authenticatedSessionFromStatus([], 'https://staging.example.test'),
    /status object/,
  )
})

test('the auth.status result can be read from the same stdout the CLI prints for --json', () => {
  // parseResultEnvelope is what verifyInstalledAuth reads; pin that the
  // pretty-printed envelope yields the fields the check asserts on.
  const data = parseResultEnvelope(prettyResult('auth.status', verifiedStatus), 'auth.status')
  assert.equal(data.loggedIn, true)
  assert.equal(data.expired, false)
  assert.equal(data.issuer, 'https://staging.example.test')
  assert.deepEqual(data.scopes, verifiedStatus.scopes)
  assert.equal(data.accessTokenExpiresAt, '[REDACTED]')
})

test('authLogoutView accepts only a confirmed auth.logged_out envelope', () => {
  const view = authLogoutView({
    status: 0,
    stderr: '',
    timedOut: false,
    stdout: jsonLines([
      resultEnvelope('auth.logged_out', {
        loggedOut: true,
        revocationAttempted: true,
        revoked: true,
        revocationReason: 'revoked',
      }),
    ]),
  })
  assert.deepEqual(view, {
    loggedOut: true,
    revocationAttempted: true,
    revoked: true,
    revocationReason: 'revoked',
  })

  // The CLI exits 0 for a logout that could not revoke the family. The smoke
  // must see that truthfully instead of reading the exit code as success.
  const unrevoked = authLogoutView({
    status: 0,
    stderr: '',
    timedOut: false,
    stdout: jsonLines([
      resultEnvelope('auth.logged_out', {
        loggedOut: true,
        revocationAttempted: true,
        revoked: false,
        revocationReason: 'remote_failed',
      }),
    ]),
  })
  assert.equal(unrevoked.revoked, false)
  assert.equal(unrevoked.revocationReason, 'remote_failed')
})

test('authLogoutView fails on a non-zero exit, an error envelope or a missing field', () => {
  assert.throws(
    () =>
      authLogoutView({
        status: 1,
        stderr: jsonLines([errorEnvelope('AUTH_CLEANUP_FAILED', 'local material not cleared')]),
        stdout: '',
        timedOut: false,
      }),
    /ocbox auth logout failed with exit code 1: AUTH_CLEANUP_FAILED: local material not cleared/,
  )
  assert.throws(
    () =>
      authLogoutView({
        status: 0,
        stderr: jsonLines([errorEnvelope('AUTH_CLEANUP_FAILED', 'local material not cleared')]),
        stdout: '',
        timedOut: false,
      }),
    /^Error: AUTH_CLEANUP_FAILED: local material not cleared$/,
  )
  assert.throws(
    () => authLogoutView({ status: 0, stderr: '', stdout: '', timedOut: false }),
    /ocbox did not print a auth\.logged_out result/,
  )
  assert.throws(
    () =>
      authLogoutView({
        status: 0,
        stderr: '',
        timedOut: false,
        stdout: jsonLines([resultEnvelope('auth.logged_out', { loggedOut: true })]),
      }),
    /did not report whether the credential was revoked/,
  )
  assert.throws(
    () =>
      authLogoutView({
        status: 0,
        stderr: '',
        timedOut: false,
        stdout: jsonLines([resultEnvelope('auth.logged_out', { loggedOut: false, revoked: true })]),
      }),
    /did not report loggedOut: true/,
  )
})

test('a timed-out setup cannot leave late-written credentials behind', async (context) => {
  let release
  let root
  let markLateCleanup
  const lateCleanup = new Promise((resolve) => {
    markLateCleanup = resolve
  })
  const pending = new Promise((resolve) => {
    release = resolve
  })
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'ocbox-cleanup-parent-'))
  context.after(async () => rm(temporaryDirectory, { recursive: true, force: true }))
  const cleanupCalls = []
  const result = runStagingJourney({
    apiUrl: 'https://staging.example.test',
    setupTimeoutMilliseconds: 10,
    environment: {},
    temporaryDirectory,
    setup: async (context) => {
      root = context.root
      await pending
      // Reproduce the dangerous operation, not its description: mkdir(recursive)
      // recreates even a directory the journey removed at timeout.
      await mkdir(context.state, { recursive: true })
      await writeFile(join(context.state, 'auth.json'), '{}\n')
      return { dedicatedLogin: true }
    },
    cleanupDirectory: async (path) => {
      cleanupCalls.push(path)
      await rm(path, { recursive: true, force: true })
      if (cleanupCalls.length === 2) markLateCleanup()
    },
  })

  await assert.rejects(result, /timed out after 10ms/)
  release()
  let deadline
  try {
    await Promise.race([
      lateCleanup,
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('late-write cleanup never ran')), 1_000)
      }),
    ])
  } finally {
    clearTimeout(deadline)
  }
  assert.deepEqual(cleanupCalls, [root, root])
  assert.equal(existsSync(root), false, 'root must be removed after the late callback settles')
})

test('a setup failure remains primary when cleanup also fails', async (context) => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'ocbox-cleanup-parent-'))
  context.after(() => rm(temporaryDirectory, { recursive: true, force: true }))
  await assert.rejects(
    runStagingJourney({
      apiUrl: 'https://staging.example.test',
      setup: async () => {
        throw new Error('primary setup failure')
      },
      temporaryDirectory,
      cleanupDirectory: async () => {
        throw new Error('EPERM: cleanup blocked')
      },
    }),
    /^Error: the staging setup failed: primary setup failure; cleanup also failed: EPERM: cleanup blocked$/,
  )
})

test('cleanup failure is appended to the journey error instead of hiding it', async (context) => {
  const command = join(tmpdir(), 'ocbox-command-that-does-not-exist')
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'ocbox-cleanup-parent-'))
  context.after(() => rm(temporaryDirectory, { recursive: true, force: true }))
  let failure
  try {
    await runStagingJourney({
      apiUrl: 'https://staging.example.test',
      command,
      setup: async () => ({ dedicatedLogin: true }),
      temporaryDirectory,
      cleanupDirectory: async () => {
        throw new Error('EPERM: cleanup blocked')
      },
    })
  } catch (error) {
    failure = error
  }

  const message = failure instanceof Error ? failure.message : String(failure)
  // POSIX reports the missing executable as a spawn rejection. Windows can
  // instead run its shell and return a nonzero command status; retain either
  // native primary failure and require the secondary cleanup suffix.
  assert.match(
    message,
    /^ocbox auth(?: could not run:| status --verify failed with exit code \d+:)/,
  )
  assert.match(message, /cleanup also failed: EPERM: cleanup blocked$/)
})

test('selfTest runs the fake CLI flow and resolves', async () => {
  const resolution = await selfTest().then(() => 'resolved')
  assert.equal(resolution, 'resolved')
})
