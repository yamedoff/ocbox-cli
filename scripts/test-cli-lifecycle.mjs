import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const cli = join(repositoryRoot, 'dist', 'index.js')

function parseEnvelope(stdout) {
  const envelope = JSON.parse(stdout)
  assert.deepEqual(Object.keys(envelope).sort(), [
    'data',
    'kind',
    'name',
    'schemaVersion',
    'timestamp',
  ])
  assert.equal(envelope.schemaVersion, 1)
  assert.equal(Number.isNaN(Date.parse(envelope.timestamp)), false)
  return envelope
}

async function invoke(cwd, args) {
  return execFileAsync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  })
}

async function invokeFailure(cwd, args) {
  try {
    await invoke(cwd, args)
    assert.fail(`Expected command to fail: ${args.join(' ')}`)
  } catch (error) {
    assert.equal(typeof error, 'object')
    assert.notEqual(error, null)
    return error
  }
}

/** Mirrors src/warm/paths.ts so the harness can own the daemon it talks to. */
function warmSocketPathFor(environment, scope) {
  const hash = createHash('sha256')
    .update([scope.apiUrl, scope.projectId, scope.stateDirectory].join('\0'))
    .digest('hex')
    .slice(0, 24)
  if (process.platform === 'win32') return `\\\\.\\pipe\\ocbox-warm-${hash}`
  const roots = []
  const configured = environment.XDG_RUNTIME_DIR
  if (configured !== undefined && isAbsolute(configured)) roots.push(configured)
  roots.push(tmpdir(), '/tmp')
  for (const root of new Set(roots)) {
    const candidate = join(root, `ocbox-${process.getuid?.() ?? 'user'}`, `warm-${hash}.sock`)
    if (Buffer.byteLength(candidate) <= 100) return candidate
  }
  return join('/tmp', `ocbox-${process.getuid?.() ?? 'user'}`, `warm-${hash}.sock`)
}

function canConnect(socketPath) {
  return new Promise((resolvePromise) => {
    const socket = createConnection(socketPath)
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolvePromise(value)
    }
    socket.setTimeout(100, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

async function waitForWarmDaemon(child, socketPath) {
  const deadline = Date.now() + 10_000
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(`Warm daemon exited before listening (${child.exitCode ?? child.signalCode})`)
    if (await canConnect(socketPath)) return
    if (Date.now() >= deadline) throw new Error('Warm daemon did not listen in time')
    await delay(25)
  }
}

/** Stops a child the harness started and resolves only once it has exited. */
async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.kill()
  await exited
}

const projectDirectory = await mkdtemp(join(tmpdir(), 'ocbox-cli-e2e-'))
const stateDirectory = join(projectDirectory, 'state')
const configPath = join(projectDirectory, 'opencloudbox.toml')
const runtimeFlags = ['--config', configPath, '--state-dir', stateDirectory]

try {
  const initialized = parseEnvelope(
    (await invoke(projectDirectory, ['init', '--provider', 'fake', ...runtimeFlags, '--json']))
      .stdout,
  )
  assert.equal(initialized.name, 'project.initialized')
  assert.equal(initialized.data.status, 'created')
  assert.equal(initialized.data.provider, 'fake')

  const providersOutput = await invoke(projectDirectory, ['providers', ...runtimeFlags, '--jsonl'])
  assert.equal(providersOutput.stdout.trim().split('\n').length, 1)
  const providers = parseEnvelope(providersOutput.stdout)
  assert.equal(providers.name, 'providers.inspected')
  assert.equal(providers.data.configuredProvider, 'fake')
  assert.equal(providers.data.providers[0].auth, 'not_required')
  assert.equal(providers.data.providers[0].capabilities.lifecycle.supportsMemoryPause, true)

  const first = parseEnvelope(
    (await invoke(projectDirectory, ['start', ...runtimeFlags, '--json'])).stdout,
  )
  const firstSessionId = first.data.session.id
  const firstSandboxId = first.data.sandbox.id
  assert.equal(first.data.session.state, 'active')

  const second = parseEnvelope(
    (await invoke(projectDirectory, ['start', '--new', ...runtimeFlags, '--json'])).stdout,
  )
  assert.notEqual(second.data.session.id, firstSessionId)
  assert.notEqual(second.data.sandbox.id, firstSandboxId)

  const listed = parseEnvelope(
    (await invoke(projectDirectory, ['ls', ...runtimeFlags, '--json'])).stdout,
  )
  assert.equal(listed.name, 'sessions.listed')
  assert.equal(listed.data.length, 2)
  assert.equal(listed.data.filter((view) => view.selected).length, 1)

  const selected = parseEnvelope(
    (await invoke(projectDirectory, ['use', firstSessionId, ...runtimeFlags, '--json'])).stdout,
  )
  assert.equal(selected.name, 'session.selected')
  assert.equal(selected.data.session.id, firstSessionId)

  const status = await invoke(projectDirectory, ['status', ...runtimeFlags])
  assert.match(
    status.stdout,
    new RegExp(
      `^\\* session=${firstSessionId} state=active project=[0-9a-f-]+ provider=running raw=fake:RUNNING`,
    ),
  )

  // `pause` is an alias of `stop`: the hosted service has no pause route, and
  // stopping keeps the box's filesystem.
  const paused = parseEnvelope(
    (await invoke(projectDirectory, ['pause', ...runtimeFlags, '--json'])).stdout,
  )
  assert.equal(paused.name, 'session.stopped')
  assert.equal(paused.data.session.state, 'stopped')
  assert.equal(paused.data.sandbox.id, firstSandboxId)

  const stopped = parseEnvelope(
    (await invoke(projectDirectory, ['stop', ...runtimeFlags, '--json'])).stdout,
  )
  assert.equal(stopped.data.session.state, 'stopped')
  assert.equal(stopped.data.sandbox.id, firstSandboxId)

  const restarted = parseEnvelope(
    (await invoke(projectDirectory, ['start', ...runtimeFlags, '--json'])).stdout,
  )
  assert.equal(restarted.data.session.state, 'active')
  assert.equal(restarted.data.sandbox.id, firstSandboxId)

  const declined = await invokeFailure(projectDirectory, ['destroy', ...runtimeFlags, '--json'])
  const declinedEnvelope = parseEnvelope(declined.stderr)
  assert.equal(declinedEnvelope.kind, 'error')
  assert.equal(declinedEnvelope.data.code, 'INVALID_STATE')

  const destroyed = parseEnvelope(
    (await invoke(projectDirectory, ['destroy', '--yes', ...runtimeFlags, '--json'])).stdout,
  )
  assert.equal(destroyed.data.session.state, 'destroyed')
  assert.equal(destroyed.data.sandbox, null)
  assert.notEqual(destroyed.data.session.sandboxDeletionVerifiedAt, null)

  const restartedAfterDestroy = parseEnvelope(
    (await invoke(projectDirectory, ['start', ...runtimeFlags, '--json'])).stdout,
  )
  assert.equal(restartedAfterDestroy.data.session.state, 'active')
  assert.notEqual(restartedAfterDestroy.data.session.id, destroyed.data.session.id)

  await hostedLifecycle()
  await hostedCreateReplay()
  process.stdout.write('CLI lifecycle E2E passed\n')
} finally {
  await rm(projectDirectory, { recursive: true, force: true })
}

/** Each invocation below launches a fresh built CLI against a loopback-only API. */
async function hostedLifecycle() {
  const infrastructure = await import(
    pathToFileURL(join(repositoryRoot, 'dist', 'infrastructure.js')).href
  )
  const root = await mkdtemp(join(tmpdir(), 'ocbox-hosted-lifecycle-'))
  const platformRoot = join(root, 'platform')
  const state = join(root, 'state')
  const config = join(root, 'opencloudbox.toml')
  const flags = ['--config', config, '--state-dir', state]
  const launchNames = new Set([
    'path',
    'pathext',
    'systemroot',
    'systemdrive',
    'windir',
    'comspec',
    'temp',
    'tmp',
    'tmpdir',
  ])
  const environment = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => launchNames.has(name.toLowerCase())),
    ),
    HOME: platformRoot,
    XDG_CONFIG_HOME: platformRoot,
    XDG_STATE_HOME: platformRoot,
    APPDATA: platformRoot,
    LOCALAPPDATA: platformRoot,
    USERPROFILE: platformRoot,
    NO_COLOR: '1',
    OCBOX_PROJECT_ID: 'hosted_project',
  }
  const now = new Date().toISOString()
  const requestId = '11111111-1111-4111-8111-111111111111'
  const calls = []
  const sessions = new Map()
  const operations = new Map()
  let creates = 0
  let missing = false
  let sessionId
  let refreshes = 0
  let longExecution = false
  // The hosted start answers at acceptance: the reply is the running shape
  // and the launch's `started` event follows only once the box adopts the
  // command, so before that the execution reads `pending` and the events
  // route is present but empty. `adoptingExecution` models exactly that gap.
  let adoptingExecution = false
  let adoptPolls = 0
  let executionCancelled = false
  let executionSessionId
  let executionSandboxId
  let executionStdout = ''
  const activeChildren = new Set()
  let warmDaemon
  const handler = async (request, response) => {
    // Drain the request body; every mock answer is fixed by path, so it is never read.
    request.resume()
    const path = new URL(request.url, 'http://127.0.0.1').pathname
    calls.push([request.method, path])
    const send = (body, status = 200) =>
      response
        .writeHead(status, {
          'content-type': 'application/json',
          'x-request-id': requestId,
        })
        .end(JSON.stringify(body))
    const absent = () => send({ error: { code: 'NOT_FOUND', message: 'missing' }, requestId }, 404)
    if (path === '/v1/auth/oauth2/token') {
      refreshes += 1
      return send({
        access_token: 'mock_rotated_access'.padEnd(48, 'a'),
        refresh_token: 'mock_rotated_refresh'.padEnd(48, 'r'),
        token_type: 'Bearer',
        expires_in: 900,
        scope: infrastructure.DEFAULT_SCOPES.join(' '),
      })
    }
    if (path === '/v1/projects/hosted_project' && request.method === 'GET') {
      return send({ id: 'hosted_project', name: 'mock', createdAt: now, updatedAt: now })
    }
    if (path === '/v1/projects/hosted_project/sessions' && request.method === 'POST') {
      creates += 1
      sessionId = `hosted_session_${creates}`
      sessions.set(sessionId, {
        id: sessionId,
        projectId: 'hosted_project',
        createdAt: now,
        updatedAt: now,
        requestedSpec: {},
        effectiveSpec: {},
        normalizedState: 'running',
        rawState: 'running',
        primarySandboxId: `hosted_sandbox_${creates}`,
        sandboxes: [
          {
            ordinal: 0,
            role: 'primary',
            active: true,
            state: 'running',
            sandboxId: `hosted_sandbox_${creates}`,
            boundAt: now,
            releasedAt: null,
          },
        ],
      })
      return operation('create', sessionId)
    }
    if (path.startsWith('/v1/operations/')) {
      return send(operations.get(path.split('/').at(-1)))
    }
    const matched = /^\/v1\/sessions\/([^/]+)(?:\/(.*))?$/.exec(path)
    if (matched) {
      const [, id, action] = matched
      const session = sessions.get(id)
      if (!session || missing) return absent()
      if (!action) return send(session)
      if (action === 'executions') {
        executionSessionId = id
        executionSandboxId = session.primarySandboxId
        executionCancelled = false
        executionStdout = ''
        return send(
          {
            id: 'hosted_execution',
            createdAt: now,
            sessionId: id,
            sandboxId: session.primarySandboxId,
          },
          202,
        )
      }
      if (action === 'stop') {
        session.sandboxes[0].state = 'stopped'
        session.normalizedState = 'stopped'
      }
      if (action === 'start') {
        session.sandboxes[0].state = 'running'
        session.normalizedState = 'running'
      }
      if (action === 'destroy') sessions.delete(id)
      return operation(action, id)
    }
    if (path === '/v1/executions/hosted_execution/cancel') {
      executionCancelled = true
      return send({ id: 'cancel_operation' }, 202)
    }
    if (path === '/v1/executions/hosted_execution') {
      // The acceptance gap: the start has answered, the box has not adopted
      // the command yet. Two reads say pending, then it runs and ends.
      if (adoptingExecution && adoptPolls > 0) {
        adoptPolls -= 1
        return send({
          id: 'hosted_execution',
          createdAt: now,
          updatedAt: now,
          sessionId: executionSessionId,
          sandboxId: executionSandboxId,
          state: 'pending',
          command: 'echo mock',
          exitCode: null,
          failureKind: null,
          failure: null,
          truncated: false,
          outputBytes: 0,
          outputLimitBytes: 1024,
        })
      }
      return send({
        id: 'hosted_execution',
        createdAt: now,
        updatedAt: now,
        sessionId: executionSessionId,
        sandboxId: executionSandboxId,
        state: executionCancelled ? 'cancelled' : longExecution ? 'running' : 'completed',
        command: longExecution ? 'sleep 600' : 'echo mock',
        exitCode: null,
        failureKind: null,
        failure: null,
        truncated: false,
        outputBytes: 0,
        outputLimitBytes: 1024,
      })
    }
    if (
      path === '/v1/executions/hosted_execution/events' &&
      (longExecution || adoptingExecution) &&
      !executionCancelled
    )
      return send({ data: [], nextCursor: null })
    if (path === '/v1/executions/hosted_execution/events')
      return send({
        data: [
          ...(executionStdout
            ? [{ sequence: 0, at: now, kind: 'stdout', stream: 'stdout', message: executionStdout }]
            : []),
          {
            sequence: executionStdout ? 1 : 0,
            at: now,
            kind: executionCancelled ? 'cancelled' : 'completed',
            stream: null,
            message: '',
          },
        ],
        nextCursor: null,
      })
    if (path === '/v1/executions/hosted_execution/result' && executionCancelled)
      return send({ kind: 'cancelled' })
    if (path === '/v1/executions/hosted_execution/result')
      return send({
        kind: 'command',
        exitCode: 0,
        stdout: executionStdout,
        stderr: '',
        truncated: false,
        outputBytes: 0,
        outputLimitBytes: 1024,
        encoding: { stdout: 'utf-8', stderr: 'utf-8' },
      })
    return absent()

    function operation(action, id) {
      const op = {
        id: `operation_${operations.size}`,
        kind: `session_${action}`,
        createdAt: now,
        updatedAt: now,
        projectId: 'hosted_project',
        sessionId: id,
        state: 'succeeded',
        progress: 100,
        requestId,
        error: null,
        resource: null,
      }
      operations.set(op.id, op)
      return send(op, 202)
    }
  }
  const server = createServer(handler)
  const otherServer = createServer(handler)
  const listen = (instance) => new Promise((done) => instance.listen(0, '127.0.0.1', done))
  await listen(server)
  await listen(otherServer)
  const origin = `http://127.0.0.1:${server.address().port}`
  const otherOrigin = `http://127.0.0.1:${otherServer.address().port}`
  environment.OCBOX_API_URL = origin
  const warmSocket = warmSocketPathFor(environment, {
    apiUrl: origin,
    projectId: 'hosted_project',
    stateDirectory: state,
  })
  const credentials = new infrastructure.ProtectedFileCredentialStore(
    infrastructure.resolvePlatformPaths({
      platform: process.platform,
      homeDirectory: platformRoot,
      environment,
      isWsl: false,
    }).credentialDirectory,
  )
  const key = { kind: 'hosted-oauth', provider: 'ocbox', accountId: 'default' }
  const metadataStore = new infrastructure.AuthMetadataStore(join(state, 'auth.json'))
  const credential = {
    tokenType: 'Bearer',
    accessToken: 'mock_hosted_access',
    refreshToken: 'mock_hosted_refresh',
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
    scopes: infrastructure.DEFAULT_SCOPES,
  }
  const metadata = {
    schemaVersion: 1,
    issuer: origin,
    clientId: infrastructure.DEFAULT_CLIENT_ID,
    scopes: infrastructure.DEFAULT_SCOPES,
    expiresAt: credential.expiresAt,
    identity: key,
    // `auth login` records the account subject, and the resolver refuses to
    // guess a state directory without one; this fixture logs in the same way.
    subject: 'hosted-lifecycle-subject',
    updatedAt: now,
  }
  const track = (pending) => {
    const child = pending.child
    activeChildren.add(child)
    const forget = () => activeChildren.delete(child)
    pending.then(forget, forget)
    return pending
  }
  const run = async (args, overrides = {}) => {
    try {
      return {
        code: 0,
        ...(await track(
          execFileAsync(
            process.execPath,
            [
              cli,
              ...args.slice(0, args[0] === 'sync' ? 2 : 1),
              ...flags,
              ...args.slice(args[0] === 'sync' ? 2 : 1),
            ],
            {
              cwd: root,
              env: { ...environment, ...overrides },
              encoding: 'utf8',
              timeout: 30_000,
            },
          ),
        )),
      }
    } catch (error) {
      return error
    }
  }
  const success = async (args) => {
    const result = await run(args)
    assert.equal(result.code, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const failure = async (args, overrides) => {
    const result = await run(args, overrides)
    assert.notEqual(result.code, 0)
    if (args[0] === 'exec') return { data: JSON.parse(result.stdout).error }
    return parseEnvelope(result.stderr)
  }
  try {
    // Start the optional warm daemon ourselves so the harness owns its pid and
    // can wait for it to exit before deleting the temp root. Its cwd stays out
    // of the root: on Windows a live process cwd keeps the directory locked.
    warmDaemon = spawn(process.execPath, [join(repositoryRoot, 'dist', 'warm-daemon.js')], {
      cwd: tmpdir(),
      env: {
        ...environment,
        OCBOX_WARM_API_URL: origin,
        OCBOX_WARM_IDLE_MS: '600000',
        OCBOX_WARM_PROJECT_ID: 'hosted_project',
        OCBOX_WARM_SOCKET: warmSocket,
        OCBOX_WARM_STATE_DIR: state,
        OCBOX_WARM_TTL_MS: '600000',
      },
      stdio: 'ignore',
      windowsHide: true,
    })
    await waitForWarmDaemon(warmDaemon, warmSocket)
    await credentials.set(key, credential)
    await metadataStore.save(metadata)
    await success(['init', '--json'])
    const started = await success(['start', '--json'])
    const hostedId = sessionId
    const localId = started.data.sandbox.id
    assert.equal(creates, 1)
    const status = await success(['status', '--json'])
    assert.equal(status.data.sandbox.id, localId)
    const executed = await success(['exec', '--json', '--', 'echo', 'mock'])
    assert.equal(executed.result.exitCode, 0)

    // The start answers at acceptance while the box is still adopting the
    // command, so the execution reads `pending` and its events route is
    // present but empty. `exec` must keep waiting through that gap and reach
    // the terminal result, naming the hosted execution on every surface.
    adoptingExecution = true
    adoptPolls = 1
    const pendingPolls = calls.length
    const adopted = await run(['exec', '--jsonl', '--', 'echo', 'mock'])
    assert.equal(adopted.code, 0, adopted.stderr)
    const adoptedEvents = adopted.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.equal(adoptedEvents.at(-1).outcome, 'remote_result')
    for (const event of adoptedEvents) {
      if (event.kind === 'event') assert.equal(event.executionId, 'hosted_execution')
    }
    assert.equal(
      calls
        .slice(pendingPolls)
        .some(([method, path]) => method === 'GET' && path === '/v1/executions/hosted_execution'),
      true,
      'the pending gap must be read through the execution route',
    )
    adoptingExecution = false

    assert.equal((await failure(['cancel', '--json'])).data.code, 'INVALID_STATE')
    longExecution = true
    const firstExecutionCall = calls.length
    const running = run(['exec', '--jsonl', '--', 'sleep', '600'])
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (
        calls
          .slice(firstExecutionCall)
          .some(([, path]) => path.endsWith('/hosted_execution/events'))
      )
        break
      await delay(25)
      assert(attempt < 199, 'exec must start before cancellation')
    }
    const cancelled = await success(['cancel', '--sandbox', localId, '--json'])
    assert.equal(cancelled.data.state, 'cancelled')
    const ended = await running
    assert.equal(ended.code, 130)
    const events = ended.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const startedEvent = events.find((event) => event.event === 'started')
    assert.equal(events.at(-1).outcome, 'cancelled')
    // Every JSONL event names the hosted execution the read commands accept,
    // not the stream's CLI-local ID; the line and the --json envelope name the
    // same one. `cancel --sandbox` answers with the CLI-local ID it was given.
    assert.equal(startedEvent.executionId, 'hosted_execution')
    assert.equal(events.at(-1).executionId, 'hosted_execution')
    const cancelCalls = calls.filter(([, path]) => path.endsWith('/hosted_execution/cancel')).length
    assert.equal((await success(['cancel', 'hosted_execution', '--json'])).data.state, 'cancelled')
    assert.equal(
      calls.filter(([, path]) => path.endsWith('/hosted_execution/cancel')).length,
      cancelCalls,
    )
    assert.equal((await failure(['cancel', '--json'])).data.code, 'INVALID_STATE')
    assert.equal((await failure(['cancel', 'unknown', '--json'])).data.code, 'SANDBOX_NOT_FOUND')
    longExecution = false

    // A rotated token in the same login retains the mapping across processes.
    await credentials.set(key, { ...credential, expiresAt: new Date(0).toISOString() })
    await success(['status', '--json'])
    assert.equal(refreshes, 1)

    // The mapping scope is the account boundary, not the credential
    // generation: a refresh or re-login of the same account rewrites the
    // volatile metadata timestamps, and the running box must stay reachable.
    // (A different issuer or project still isolates; those are asserted below.)
    const sessionCalls = () => calls.filter(([, path]) => path.startsWith('/v1/sessions/')).length
    let before = sessionCalls()
    await metadataStore.save({ ...metadata, updatedAt: new Date(Date.now() + 1000).toISOString() })
    assert.equal((await success(['status', '--json'])).data.session.state, 'active')
    assert.equal((await success(['cancel', 'hosted_execution', '--json'])).data.state, 'cancelled')
    assert.equal((await success(['exec', '--json', '--', 'echo', 'mock'])).result.exitCode, 0)
    assert(sessionCalls() > before, 'a refreshed login must still reach the running box')
    await metadataStore.save(metadata)
    before = sessionCalls()
    await metadataStore.save({ ...metadata, issuer: otherOrigin })
    assert.equal(
      (await failure(['status', '--json'], { OCBOX_API_URL: otherOrigin })).data.code,
      'SANDBOX_NOT_FOUND',
    )
    assert.equal(sessionCalls(), before)
    await metadataStore.save(metadata)
    assert.equal(
      (await failure(['status', '--json'], { OCBOX_PROJECT_ID: 'other_project' })).data.code,
      'SANDBOX_NOT_FOUND',
    )
    assert.equal(sessionCalls(), before)

    const stopped = await success(['stop', '--json'])
    assert.equal(stopped.data.sandbox.id, localId)
    assert.equal(stopped.data.session.state, 'stopped')
    const destroyed = await success(['destroy', '--yes', '--json'])
    assert.equal(destroyed.data.session.state, 'destroyed')
    assert.equal(creates, 1)
    for (const action of ['executions', 'stop', 'destroy']) {
      assert.equal(
        calls.some(
          ([method, path]) => method === 'POST' && path === `/v1/sessions/${hostedId}/${action}`,
        ),
        true,
      )
    }

    await success(['start', '--new', '--json'])
    missing = true
    const stale = await failure(['status', '--json'])
    assert.equal(stale.data.code, 'SANDBOX_NOT_FOUND')
    assert.equal(stale.data.providerCode, 'HOSTED_MAPPING_STALE')
    assert.match(stale.data.message, /mapping is stale/)
    before = sessionCalls()
    for (const args of [
      ['start', '--json'],
      ['exec', '--json', '--', 'echo', 'mock'],
      ['stop', '--json'],
      ['destroy', '--yes', '--json'],
    ]) {
      const error = await failure(args)
      assert.equal(error.data.code, 'SANDBOX_NOT_FOUND')
      assert.match(error.data.message, /mapping is stale/)
      if (args[0] !== 'exec') assert.equal(error.data.providerCode, 'HOSTED_MAPPING_STALE')
    }
    assert.equal(
      sessionCalls(),
      before,
      'persisted stale mapping must fail before any hosted session call',
    )
    assert.equal(creates, 2, 'stale mapping must never create a replacement')
    process.stdout.write(
      'CLI hosted lifecycle E2E passed (cross-process start/status/exec/stop/destroy, refresh, scope isolation, persistent stale 404)\n',
    )
  } finally {
    for (const instance of [server, otherServer]) {
      await new Promise((done) => {
        instance.close(done)
        instance.closeAllConnections()
      })
    }
    for (const child of activeChildren) await stopChild(child)
    if (warmDaemon !== undefined) {
      await stopChild(warmDaemon)
      assert.equal(
        warmDaemon.exitCode === null && warmDaemon.signalCode === null,
        false,
        'the warm daemon must exit before the temp root is removed',
      )
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

/**
 * A95: when a create's answer is lost, the CLI finds the box by replaying the
 * create with the SAME Idempotency-Key and the byte-identical body, never by
 * matching specs. Each invocation is a fresh built CLI against a loopback API.
 */
async function hostedCreateReplay() {
  const infrastructure = await import(
    pathToFileURL(join(repositoryRoot, 'dist', 'infrastructure.js')).href
  )
  const root = await mkdtemp(join(tmpdir(), 'ocbox-create-replay-'))
  const platformRoot = join(root, 'platform')
  const state = join(root, 'state')
  const config = join(root, 'opencloudbox.toml')
  const flags = ['--config', config, '--state-dir', state]
  const environment = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => name.toLowerCase() === 'path'),
    ),
    HOME: platformRoot,
    XDG_CONFIG_HOME: platformRoot,
    XDG_STATE_HOME: platformRoot,
    APPDATA: platformRoot,
    LOCALAPPDATA: platformRoot,
    USERPROFILE: platformRoot,
    NO_COLOR: '1',
    OCBOX_PROJECT_ID: 'hosted_project',
  }
  const now = new Date().toISOString()
  const requestId = '11111111-1111-4111-8111-111111111111'
  /**
   * The server journal, keyed by Idempotency-Key: what the first send wrote.
   * `lostAnswers` drops that many replies after journaling (the A95 incident).
   */
  const journal = new Map()
  const posted = []
  const sessions = new Map()
  const operations = new Map()
  let nextSession = 0
  /**
   * How many create replies to drop. The transport replays an idempotency-keyed
   * POST up to twice, so the incident needs every attempt's reply dropped while
   * the server journals the box once.
   */
  let dropReplies = 0
  const handler = (request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      const path = new URL(request.url, 'http://127.0.0.1').pathname
      const send = (answer, status = 200) =>
        response
          .writeHead(status, {
            'content-type': 'application/json',
            'x-request-id': requestId,
          })
          .end(JSON.stringify(answer))
      const absent = () =>
        send({ error: { code: 'NOT_FOUND', message: 'missing' }, requestId }, 404)
      if (path === '/v1/auth/oauth2/token')
        return send({
          access_token: 'mock_rotated_access'.padEnd(48, 'a'),
          refresh_token: 'mock_rotated_refresh'.padEnd(48, 'r'),
          token_type: 'Bearer',
          expires_in: 900,
          scope: infrastructure.DEFAULT_SCOPES.join(' '),
        })
      if (path === '/v1/projects/hosted_project' && request.method === 'GET')
        return send({ id: 'hosted_project', name: 'mock', createdAt: now, updatedAt: now })
      if (path === '/v1/projects/hosted_project/sessions' && request.method === 'POST') {
        const key = request.headers['idempotency-key']
        posted.push({ key, body })
        const drop = () => {
          dropReplies -= 1
          request.socket.destroy()
        }
        // Same key + same body is a replay: answer the journal's box. A
        // different body under a used key is the server's 409.
        const existing = journal.get(key)
        if (existing !== undefined) {
          if (existing.body !== body) {
            return send(
              {
                error: {
                  code: 'IDEMPOTENCY_CONFLICT',
                  message: 'This Idempotency-Key was already used for a different request',
                  reasonCode: 'api_idempotency_conflict',
                },
                requestId,
              },
              409,
            )
          }
          if (dropReplies > 0) return drop()
          return accepted(existing.sessionId, true)
        }
        nextSession += 1
        const sessionId = `hosted_session_${nextSession}`
        const session = sessionBody(sessionId)
        sessions.set(sessionId, session)
        journal.set(key, { body, sessionId })
        if (dropReplies > 0) return drop()
        return accepted(sessionId, false)
      }
      const matched = /^\/v1\/sessions\/([^/]+)$/.exec(path)
      if (matched !== null && request.method === 'GET') {
        const session = sessions.get(matched[1])
        return session === undefined ? absent() : send(session)
      }
      const operation = /^\/v1\/operations\/([^/]+)$/.exec(path)
      if (operation !== null && request.method === 'GET') {
        const op = operations.get(operation[1])
        return op === undefined ? absent() : send(op)
      }
      return absent()

      function sessionBody(sessionId) {
        return {
          createdAt: now,
          effectiveSpec: {},
          id: sessionId,
          normalizedState: 'running',
          primarySandboxId: `hosted_sandbox_${sessionId}`,
          projectId: 'hosted_project',
          rawState: 'running',
          requestedSpec: {},
          sandboxes: [
            {
              active: true,
              boundAt: now,
              ordinal: 0,
              releasedAt: null,
              role: 'primary',
              sandboxId: `hosted_sandbox_${sessionId}`,
              state: 'running',
            },
          ],
          updatedAt: now,
        }
      }
      function accepted(sessionId, replayed) {
        const op = {
          id: `opc_${sessionId}`,
          kind: 'session_create',
          createdAt: now,
          updatedAt: now,
          projectId: 'hosted_project',
          sessionId,
          state: 'succeeded',
          progress: 100,
          requestId: sessionId,
          error: null,
          resource: null,
        }
        operations.set(op.id, op)
        response
          .writeHead(202, {
            'content-type': 'application/json',
            'x-request-id': requestId,
            ...(replayed ? { 'idempotency-replayed': 'true' } : {}),
          })
          .end(JSON.stringify({ ...op, session: sessions.get(sessionId) }))
      }
    })
  }
  const server = createServer(handler)
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  environment.OCBOX_API_URL = `http://127.0.0.1:${server.address().port}`
  const credentials = new infrastructure.ProtectedFileCredentialStore(
    infrastructure.resolvePlatformPaths({
      platform: process.platform,
      homeDirectory: platformRoot,
      environment,
      isWsl: false,
    }).credentialDirectory,
  )
  const metadataStore = new infrastructure.AuthMetadataStore(join(state, 'auth.json'))
  await credentials.set(
    { kind: 'hosted-oauth', provider: 'ocbox', accountId: 'default' },
    {
      accessToken: 'mock_hosted_access',
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
      refreshToken: 'mock_hosted_refresh',
      scopes: infrastructure.DEFAULT_SCOPES,
      tokenType: 'Bearer',
    },
  )
  await metadataStore.save({
    schemaVersion: 1,
    issuer: environment.OCBOX_API_URL,
    clientId: infrastructure.DEFAULT_CLIENT_ID,
    scopes: infrastructure.DEFAULT_SCOPES,
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
    identity: { kind: 'hosted-oauth', provider: 'ocbox', accountId: 'default' },
    subject: 'create-replay-subject',
    updatedAt: now,
  })
  const run = async (args) => {
    try {
      return {
        code: 0,
        stdout: await runCli(args),
        stderr: '',
      }
    } catch (error) {
      return error
    }
  }
  const runCli = (args) =>
    execFileAsync(process.execPath, [cli, ...args, ...flags], {
      cwd: root,
      env: environment,
      encoding: 'utf8',
      timeout: 30_000,
    }).then((result) => result.stdout)
  try {
    const init = parseEnvelope((await runCli(['init', '--json'])).toString())
    assert.equal(init.name, 'project.initialized')

    // 1. The answer to the first create is lost after the server journals it.
    // Three dropped replies cover the POST and the transport's two replays.
    dropReplies = 3
    const lost = await run(['start', '--new', '--json'])
    assert.notEqual(lost.code, 0)
    // The transport replayed the keyed POST twice before giving up; the server
    // journaled one box for the key.
    assert.equal(posted.length, 3)
    const refusedKey = posted[0].key
    assert.ok(refusedKey.startsWith('create:'), 'the create carried its key')
    assert.equal(sessions.size, 1)

    // The resume replays the same key and body, and adopts the first box.
    const recovered = await run(['start', '--json'])
    assert.equal(recovered.code, 0, recovered.stderr)
    const recoveredEnvelope = parseEnvelope(recovered.stdout)
    assert.equal(recoveredEnvelope.data.session.state, 'active')
    assert.equal(posted.length, 4)
    assert.equal(posted[3].key, refusedKey, 'the replay reused the persisted key')
    assert.equal(posted[3].body, posted[0].body, 'the replay body is byte-identical')
    assert.equal(sessions.size, 1, 'no second box was created')

    // 2. A second, distinct box, whose answer is lost too: three resumes all
    // carry its one key and one body, and no third box appears.
    const before = posted.length
    dropReplies = 3
    const lostAgain = await run(['start', '--new', '--json'])
    assert.notEqual(lostAgain.code, 0)
    for (let resume = 0; resume < 3; resume += 1) {
      // The first resume adopts the mapped box; the rest reconcile it.
      const resumed = await run(['start', '--json'])
      assert.equal(resumed.code, 0, resumed.stderr)
    }
    const replays = posted.slice(before)
    assert.ok(replays.length >= 2)
    assert.equal(new Set(replays.map((post) => post.key)).size, 1, 'one key across resumes')
    assert.equal(new Set(replays.map((post) => post.body)).size, 1, 'one body across resumes')
    assert.equal(sessions.size, 2, 'the second create made exactly one more box')

    process.stdout.write(
      'CLI create replay E2E passed (lost answer replayed with the same key and body, one box)\n',
    )
  } finally {
    await new Promise((done) => {
      server.close(done)
      server.closeAllConnections()
    })
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}
