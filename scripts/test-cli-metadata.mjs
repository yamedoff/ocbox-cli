import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { chmod, chown, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

// Pass an extracted npm tarball's package directory to exercise the same
// authenticated commands from the packed artifact instead of the checkout.
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const packageRoot = process.argv[2] === undefined ? repository : resolve(process.argv[2])
const infra = await import(pathToFileURL(join(packageRoot, 'dist', 'infrastructure.js')).href)
const temporary = await mkdtemp(join(tmpdir(), 'ocbox-metadata-'))
const platformRoot = join(temporary, 'platform')
const stateRoot = join(temporary, 'state')
const credential = {
  accessToken: 'fixture-access-'.padEnd(48, 'a'),
  refreshToken: 'fixture-refresh-'.padEnd(48, 'r'),
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  scopes: [...infra.DEFAULT_SCOPES],
  tokenType: 'Bearer',
}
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
const baseEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => launchNames.has(name.toLowerCase())),
)
const isolated =
  process.platform === 'win32'
    ? { APPDATA: platformRoot, LOCALAPPDATA: platformRoot, USERPROFILE: platformRoot }
    : process.platform === 'darwin'
      ? { HOME: platformRoot }
      : { HOME: platformRoot, XDG_CONFIG_HOME: platformRoot, XDG_STATE_HOME: platformRoot }
const environment = { ...baseEnvironment, ...isolated }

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

const calls = []
const project = {
  id: randomUUID(),
  name: 'Onboarding',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
}
const resourceEnvironment = { ...project, id: randomUUID(), projectId: project.id, selected: false }
let responseMode = 'normal'
let onboardingCreated = false
let provisioning = false
let operationPolls = 0
let provisioningPolls = 0
let destroying = false
let deletionPolls = 0
let executionEventsRead = false
const hostedOperation = {
  id: 'op_onboarding',
  kind: 'session_create',
  state: 'succeeded',
  progress: 100,
  projectId: project.id,
  sessionId: 'sess_onboarding',
  requestId: randomUUID(),
  resource: null,
  error: null,
  createdAt: project.createdAt,
  updatedAt: project.updatedAt,
}
const hostedSession = {
  id: 'sess_onboarding',
  projectId: project.id,
  normalizedState: 'running',
  rawState: 'running',
  primarySandboxId: 'sbx_onboarding',
  requestedSpec: {},
  effectiveSpec: {},
  sandboxes: [
    {
      role: 'primary',
      ordinal: 0,
      active: true,
      sandboxId: 'sbx_onboarding',
      state: 'running',
      boundAt: project.createdAt,
      releasedAt: null,
    },
  ],
  createdAt: project.createdAt,
  updatedAt: project.updatedAt,
}
const server = createServer(async (request, response) => {
  // Never emit bearer values, even on fixture assertion failures.
  const authorized = request.headers.authorization === `Bearer ${credential.accessToken}`
  if (!authorized) {
    response.writeHead(401, { 'content-type': 'application/json' }).end('{}')
    return
  }
  let text = ''
  for await (const chunk of request) text += chunk
  const url = new URL(request.url, 'http://127.0.0.1')
  const body = text.length === 0 ? null : JSON.parse(text)
  calls.push({
    method: request.method,
    path: url.pathname,
    query: url.searchParams,
    body,
    key: request.headers['idempotency-key'],
  })
  let result
  if (responseMode === 'malformed') {
    response.writeHead(200, { 'content-type': 'application/json' }).end('fixture-private-field')
    return
  }
  if (responseMode === 'forbidden') {
    response.writeHead(403, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        error: { code: 'AUTH_FORBIDDEN', message: 'Forbidden' },
        requestId: randomUUID(),
      }),
    )
    return
  }
  if (
    responseMode === 'onboarding' &&
    url.pathname.endsWith('/sessions') &&
    request.method === 'POST'
  ) {
    provisioning = true
    destroying = false
    operationPolls = 0
    provisioningPolls = 0
    response
      .writeHead(202, {
        'content-type': 'application/json',
        location: `/v1/operations/${hostedOperation.id}`,
      })
      .end(
        JSON.stringify({
          ...hostedOperation,
          state: 'pending',
          progress: 0,
          session: { ...hostedSession, normalizedState: 'provisioning', rawState: 'provisioning' },
        }),
      )
    return
  }
  if (responseMode === 'onboarding' && url.pathname.includes('/operations/')) {
    response.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        ...hostedOperation,
        state: ++operationPolls === 1 ? 'running' : 'succeeded',
      }),
    )
    return
  }
  if (responseMode === 'onboarding' && url.pathname.endsWith('/destroy')) {
    destroying = true
    deletionPolls = 0
    response.writeHead(503, { 'content-type': 'application/json', 'retry-after': '0' }).end(
      JSON.stringify({
        error: { code: 'SERVICE_UNAVAILABLE', message: 'Sandbox is destroying' },
        requestId: randomUUID(),
      }),
    )
    return
  }
  if (responseMode === 'onboarding' && url.pathname.includes('/executions')) {
    assert(!provisioning && !destroying, 'exec requires a running sandbox')
    const output = 'hosted-exec-ok\n'
    let executionResult
    if (url.pathname.endsWith('/events')) {
      executionResult = {
        data: executionEventsRead
          ? []
          : [
              {
                at: project.updatedAt,
                sequence: 0,
                kind: 'stdout',
                stream: 'stdout',
                message: output,
              },
            ],
        nextCursor: null,
      }
      executionEventsRead = true
    } else if (url.pathname.endsWith('/result')) {
      executionResult = {
        kind: 'command',
        exitCode: 0,
        stdout: output,
        stderr: '',
        outputBytes: output.length,
        outputLimitBytes: 1048576,
        truncated: false,
        encoding: { stdout: 'utf-8', stderr: 'utf-8' },
      }
    } else {
      executionResult = {
        id: 'exec_onboarding',
        command: 'echo hosted-exec-ok',
        sessionId: hostedSession.id,
        sandboxId: hostedSession.primarySandboxId,
        state: 'completed',
        exitCode: 0,
        failure: null,
        failureKind: null,
        outputBytes: output.length,
        outputLimitBytes: 1048576,
        truncated: false,
        createdAt: project.createdAt,
        updatedAt: project.updatedAt,
      }
    }
    response
      .writeHead(request.method === 'POST' ? 202 : 200, { 'content-type': 'application/json' })
      .end(JSON.stringify(executionResult))
    return
  }
  if (responseMode === 'onboarding' && url.pathname.includes('/sessions/')) {
    if (provisioning && ++provisioningPolls > 1) provisioning = false
    const deleted = destroying && ++deletionPolls > 2
    response.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        ...hostedSession,
        normalizedState: destroying
          ? deleted
            ? 'destroyed'
            : 'destroying'
          : provisioning
            ? 'provisioning'
            : 'running',
        rawState: destroying
          ? deleted
            ? 'destroyed'
            : 'destroying'
          : provisioning
            ? 'provisioning'
            : 'running',
        ...(deleted ? { sandboxes: [], primarySandboxId: null } : {}),
      }),
    )
    return
  }
  if (url.pathname === '/v1/projects' && request.method === 'GET') {
    result =
      responseMode === 'onboarding'
        ? {
            data: onboardingCreated ? [{ ...project, name: basename(temporary) }] : [],
            nextCursor: null,
          }
        : { data: [project], nextCursor: 'next+/=' }
  } else if (url.pathname.endsWith('/environments') && request.method === 'GET') {
    result = { data: [resourceEnvironment], nextCursor: null }
  } else if (url.pathname.includes('/environments')) {
    result = { ...resourceEnvironment, ...body }
  } else {
    result = { ...project, ...body }
    if (responseMode === 'onboarding' && request.method === 'POST') onboardingCreated = true
  }
  if (responseMode === 'private') result.privateToken = 'fixture-private-field'
  response
    .writeHead(request.method === 'POST' ? 201 : 200, {
      'content-type': 'application/json',
      'x-request-id': randomUUID(),
      'idempotency-replayed': 'true',
    })
    .end(JSON.stringify(result))
})

async function run(args, extraEnvironment = {}, fails = false, processOptions = {}) {
  let output
  const separator = args.indexOf('--')
  const commonFlags = ['--json', '--state-dir', stateRoot]
  const cliArgs =
    separator < 0
      ? [...args, ...commonFlags]
      : [...args.slice(0, separator), ...commonFlags, ...args.slice(separator)]
  try {
    output = await promisify(execFile)(
      process.execPath,
      [join(packageRoot, 'dist', 'index.js'), ...cliArgs],
      {
        cwd: temporary,
        env: { ...environment, ...extraEnvironment },
        timeout: 30_000,
        windowsHide: true,
        ...processOptions,
      },
    )
    assert(!fails, 'command must fail closed')
  } catch (error) {
    if (!fails || typeof error.stdout !== 'string') throw error
    output = error
    assert.equal(error.code, 1)
  }
  assert(
    !output.stdout.includes(credential.accessToken) &&
      !output.stderr.includes(credential.accessToken),
    'output must redact credentials',
  )
  return JSON.parse(output.stdout.trim() || output.stderr.trim())
}

let warmDaemon
try {
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const issuer = `http://127.0.0.1:${server.address().port}`
  environment.OCBOX_API_URL = issuer
  // Own the warm daemon the exec path would otherwise start detached, so the
  // harness can stop it and wait before removing the temp root (Windows keeps
  // the state files locked until the daemon exits). Its cwd stays out of the
  // root for the same reason.
  const warmSocket = warmSocketPathFor(environment, {
    apiUrl: issuer,
    projectId: project.id,
    stateDirectory: stateRoot,
  })
  warmDaemon = spawn(process.execPath, [join(packageRoot, 'dist', 'warm-daemon.js')], {
    cwd: tmpdir(),
    env: {
      ...environment,
      OCBOX_WARM_API_URL: issuer,
      OCBOX_WARM_IDLE_MS: '600000',
      OCBOX_WARM_PROJECT_ID: project.id,
      OCBOX_WARM_SOCKET: warmSocket,
      OCBOX_WARM_STATE_DIR: stateRoot,
      OCBOX_WARM_TTL_MS: '600000',
    },
    stdio: 'ignore',
    windowsHide: true,
  })
  await waitForWarmDaemon(warmDaemon, warmSocket)
  const key = {
    accountId: infra.CLI_CREDENTIAL_ACCOUNT_ID,
    kind: 'hosted-oauth',
    provider: infra.CLI_CREDENTIAL_PROVIDER,
  }
  const store = new infra.ProtectedFileCredentialStore(
    infra.resolvePlatformPaths({
      platform: process.platform,
      homeDirectory: platformRoot,
      environment,
      isWsl: false,
    }).credentialDirectory,
  )
  const metadata = new infra.AuthMetadataStore(join(stateRoot, 'auth.json'))
  await store.set(key, credential)
  const binding = {
    schemaVersion: 1,
    issuer,
    clientId: infra.protocolEndpointsFromIssuer(issuer).clientId,
    scopes: credential.scopes,
    expiresAt: credential.expiresAt,
    identity: key,
    // `auth login` records the account subject, and the resolver refuses to
    // guess a state directory without one; this fixture logs in the same way.
    subject: 'metadata-fixture-subject',
    updatedAt: new Date().toISOString(),
  }
  await metadata.save(binding)
  const retryKey = randomUUID()
  const commands = [
    ['project', 'list', '--limit', '2', '--cursor', 'start+/='],
    ['project', 'create', '--name', 'Created', '--idempotency-key', retryKey],
    ['project', 'get', '--project-id', project.id],
    [
      'project',
      'update',
      '--project-id',
      project.id,
      '--name',
      'Renamed',
      '--idempotency-key',
      retryKey,
    ],
    ['environment', 'list', '--project-id', project.id],
    [
      'environment',
      'create',
      '--project-id',
      project.id,
      '--name',
      'Development',
      '--idempotency-key',
      retryKey,
    ],
    ['environment', 'get', '--environment-id', resourceEnvironment.id],
    [
      'environment',
      'update',
      '--environment-id',
      resourceEnvironment.id,
      '--selected',
      'false',
      '--idempotency-key',
      retryKey,
    ],
  ]
  for (const command of commands) {
    const output = await run(command)
    assert.equal(output.kind, 'result', 'stable result envelope is required')
    assert.equal(output.name, `${command[0]}.${command[1]}`)
    assert.equal(output.data.meta.replay, true)
    assert.equal(output.data.meta.status, command[1] === 'create' ? 201 : 200)
    const resource = output.data.resource
    if (command[1] === 'list') {
      assert.equal(resource.data.length, 1)
      assert.equal(
        resource.data[0].id,
        command[0] === 'project' ? project.id : resourceEnvironment.id,
      )
    } else assert.equal(resource.id, command[0] === 'project' ? project.id : resourceEnvironment.id)
    if (command[0] === 'environment' && command[1] === 'update')
      assert.equal(resource.selected, false)
  }
  assert.equal(calls.length, 8, 'every registered command must issue exactly one HTTP request')
  assert.deepEqual(
    calls.map((call) => call.path),
    [
      '/v1/projects',
      '/v1/projects',
      `/v1/projects/${project.id}`,
      `/v1/projects/${project.id}`,
      `/v1/projects/${project.id}/environments`,
      `/v1/projects/${project.id}/environments`,
      `/v1/environments/${resourceEnvironment.id}`,
      `/v1/environments/${resourceEnvironment.id}`,
    ],
  )
  assert.deepEqual(
    calls.map((call) => call.body),
    [
      null,
      { name: 'Created' },
      null,
      { name: 'Renamed' },
      null,
      { name: 'Development' },
      null,
      { selected: false },
    ],
  )
  assert.deepEqual(
    calls.map((call) => call.method),
    ['GET', 'POST', 'GET', 'PATCH', 'GET', 'POST', 'GET', 'PATCH'],
  )
  assert.equal(calls[0].query.get('limit'), '2')
  assert.equal(calls[0].query.get('cursor'), 'start+/=')
  assert.deepEqual(calls[7].body, { selected: false })
  for (const index of [1, 3, 5, 7]) assert.equal(calls[index].key, retryKey)
  responseMode = 'forbidden'
  assert(JSON.stringify(await run(['project', 'list'], {}, true)).includes('AUTH_FORBIDDEN'))
  responseMode = 'private'
  const rejected = JSON.stringify(
    await run(['project', 'get', '--project-id', project.id], {}, true),
  )
  assert(rejected.includes('INTERNAL') && !rejected.includes('fixture-private-field'))
  responseMode = 'malformed'
  const malformed = JSON.stringify(await run(['project', 'list'], {}, true))
  assert(malformed.includes('INTERNAL') && !malformed.includes('fixture-pr'))
  responseMode = 'onboarding'
  const beforeInit = calls.length
  await run(['init'])
  assert.equal(calls[beforeInit].method, 'GET')
  assert.deepEqual(calls[beforeInit + 1].body, { name: basename(temporary) })
  const workspacePath = join(temporary, 'opencloudbox.toml')
  const config = await readFile(workspacePath, 'utf8')
  assert(config.includes('name = "ocbox"') && config.includes(project.id))
  const beforeRepeat = calls.length
  await run(['init'])
  assert.equal(
    calls.length,
    beforeRepeat + 1,
    'saved project must be checked against the signed-in account',
  )
  assert.equal(calls[beforeRepeat].path, `/v1/projects/${project.id}`)
  assert.equal(calls[beforeRepeat].method, 'GET')
  await rm(workspacePath)
  await run(['init'])
  assert.equal(
    calls.length,
    beforeRepeat + 2,
    'matching directory project must be reused without POST',
  )
  const started = await run(['start'])
  assert.equal(started.data.session.state, 'active')
  assert(operationPolls >= 2 && provisioningPolls >= 2, 'start must wait through provisioning')
  const executed = await run(['exec', '--', 'echo', 'hosted-exec-ok'])
  assert.equal(executed.outcome, 'remote_result')
  assert.equal(executed.result.exitCode, 0)
  const creation = calls.findLast(
    (call) => call.path.endsWith('/sessions') && call.method === 'POST',
  )
  assert.equal(creation.path, `/v1/projects/${project.id}/sessions`)
  assert.deepEqual(creation.body, {}, 'no flags/config overrides means server free default')
  await run(['start', '--new', '--cpu', '2', '--image', 'node:24'])
  assert.deepEqual(
    calls.findLast((call) => call.path.endsWith('/sessions') && call.method === 'POST').body,
    { requestedSpec: { cpu: '2', image: 'node:24' } },
  )
  const destroyed = await run(['destroy', '--yes'])
  assert.equal(destroyed.data.session.state, 'destroyed')
  assert(deletionPolls >= 3, 'destroy must wait for delayed confirmation')
  if (process.platform !== 'win32' && process.getuid && process.getgid) {
    const privileged = process.getuid() === 0
    const uid = privileged ? 65534 : process.getuid()
    const gid = privileged ? 65534 : process.getgid()
    const writeOnly = join(temporary, 'write-only')
    const writeOnlyConfig = join(writeOnly, 'opencloudbox.toml')
    await mkdir(writeOnly)
    if (privileged) {
      await chmod(temporary, 0o755)
      await chown(writeOnly, uid, gid)
      await promisify(execFile)('chown', ['-R', `${uid}:${gid}`, platformRoot, stateRoot])
    }
    await chmod(writeOnly, 0o200)
    const probeSource =
      "const {access}=await import('node:fs/promises');try{await access(process.argv[1],Number(process.argv[2]));process.stdout.write('ok')}catch(error){process.stdout.write(error.code)}"
    const probeAccess = async (mode) =>
      (
        await promisify(execFile)(
          process.execPath,
          ['--input-type=module', '-e', probeSource, writeOnly, String(mode)],
          { env: baseEnvironment, uid, gid },
        )
      ).stdout.trim()
    assert.equal(await probeAccess(constants.W_OK), 'ok')
    assert.equal(await probeAccess(constants.W_OK | constants.X_OK), 'EACCES')
    onboardingCreated = false
    responseMode = 'onboarding'
    const beforeWriteOnlyInit = calls.length
    let refusal
    try {
      refusal = await run(['init', '--config', writeOnlyConfig], {}, true, { uid, gid })
      assert.equal(calls.length, beforeWriteOnlyInit, 'EACCES must precede every HTTP call')
      assert.equal(onboardingCreated, false, 'EACCES must not create a hosted project')
    } finally {
      await chmod(writeOnly, 0o700)
    }
    assert.equal(refusal.data.code, 'CONFIG_INVALID')
    assert.equal(
      refusal.data.message,
      'Cannot write opencloudbox.toml: permission denied (EACCES); make the file or its parent directory writable and rerun ocbox init.',
    )
    await assert.rejects(readFile(writeOnlyConfig), { code: 'ENOENT' })
    console.log(`Init native write-only-parent regression passed as uid ${uid} (parent mode 0200)`)
  }
  responseMode = 'normal'
  const callCount = calls.length
  await metadata.save({ ...binding, issuer: 'https://foreign.test' })
  await run(['project', 'list'], {}, true)
  assert.equal(calls.length, callCount, 'foreign issuer credentials must never reach HTTP')
  await metadata.clear()
  await store.delete(key)
  await run(
    ['project', 'list'],
    { OCBOX_API_TOKEN: credential.accessToken, OCBOX_TOKEN: credential.accessToken },
    true,
  )
  assert.equal(calls.length, callCount, 'static environment tokens must never reach HTTP')
  console.log(
    'CLI metadata: zero-config init/create/reuse/start/spec and eight authenticated HTTP commands, pagination, replay keys, protected issuer binding, and fail-closed output passed',
  )
} finally {
  if (warmDaemon !== undefined) {
    await stopChild(warmDaemon)
    assert.equal(
      warmDaemon.exitCode === null && warmDaemon.signalCode === null,
      false,
      'the warm daemon must exit before the temp root is removed',
    )
  }
  await new Promise((resolveClose) => server.close(resolveClose))
  await rm(temporary, { recursive: true, force: true })
}
