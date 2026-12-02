#!/usr/bin/env node
/**
 * Measures what one `ocbox exec` costs against a loopback-only mock API: the
 * request count per route and the end-to-end wall time, for a run that ends at
 * a fixed wall time after it is created — the way a real command does.
 *
 * Usage: node scripts/measure-exec-polls.mjs [--cli <path>] [--runs <n>]
 *        [--duration-ms <n>] [--latency-ms <n>] [--timeout-ms <n>]
 *
 * The mock answers like the hosted execution service documents. Until
 * `--duration-ms` after the execution was created, the event page is empty
 * (`nextCursor: null`) and the execution reads `running`; a stdout line is
 * written at the halfway point so the output path is exercised too. Once that
 * time has passed, one page carries the output, the terminal event and the
 * final state, as the server writes them together. Every request is delayed by
 * `--latency-ms`, so a client that polls more slowly pays at most one poll
 * interval of tail latency, not one interval per empty page.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseArguments(argv) {
  const options = {
    cli: join(repositoryRoot, 'dist', 'index.js'),
    durationMs: 2_000,
    latencyMs: 50,
    runs: 3,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    const value = () => argv[++index]
    if (argument === '--cli') options.cli = resolve(value())
    else if (argument === '--runs') options.runs = Number(value())
    else if (argument === '--duration-ms') options.durationMs = Number(value())
    else if (argument === '--latency-ms') options.latencyMs = Number(value())
    else throw new Error(`Unknown argument: ${argument}`)
  }
  return options
}

/** The infrastructure module the built CLI ships, for its platform paths. */
async function loadInfrastructure() {
  return await import(pathToFileURL(join(repositoryRoot, 'dist', 'infrastructure.js')).href)
}

async function main() {
  const options = parseArguments(process.argv.slice(2))
  const infrastructure = await loadInfrastructure()
  const root = await mkdtemp(join(tmpdir(), 'ocbox-measure-exec-'))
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
    OCBOX_DISABLE_VERSION_GATE: '1',
    OCBOX_TRACE: '1',
    // The measurement is of the direct API path, not a warm daemon lookup.
    OCBOX_WARM: '0',
    OCBOX_PROJECT_ID: 'measure_project',
  }
  const now = new Date().toISOString()
  const requestId = '11111111-1111-4111-8111-111111111111'
  await writeFile(
    config,
    [
      'schemaVersion = 1',
      'projectId = "measure_project"',
      '',
      '[provider]',
      'name = "ocbox"',
      '',
      '[sandbox]',
      'operatingSystem = "linux"',
      'architecture = "x86_64"',
      'environmentName = "development"',
      '',
      '[network]',
      'egress = "open"',
      'allowedHosts = []',
      'directInbound = "blocked"',
      'previews = "authenticated_only"',
      '',
      '[lifecycle]',
      '',
      '[source]',
      'kind = "none"',
      '',
      '[env]',
      '',
    ].join('\n'),
  )
  const session = {
    id: 'measure_session',
    projectId: 'measure_project',
    createdAt: now,
    updatedAt: now,
    requestedSpec: {},
    effectiveSpec: {},
    normalizedState: 'running',
    rawState: 'running',
    primarySandboxId: 'measure_sandbox',
    sandboxes: [
      {
        ordinal: 0,
        role: 'primary',
        active: true,
        state: 'running',
        sandboxId: 'measure_sandbox',
        boundAt: now,
        releasedAt: null,
      },
    ],
  }
  const counts = new Map()
  const operations = new Map()
  let sessionActive = false
  /** The wall time at which the current execution finishes, and its creation time. */
  let executionCreatedAt = 0
  let executionEndsAt = 0
  let executionStarted = false
  const finished = () => executionStarted && Date.now() >= executionEndsAt
  /** True once the command's halfway mark passed, so its output exists. */
  const halfway = () =>
    executionStarted &&
    Date.now() >= executionCreatedAt + (executionEndsAt - executionCreatedAt) / 2
  const handler = (request, response) => {
    request.resume()
    const path = new URL(request.url, 'http://127.0.0.1').pathname
    const key = `${request.method} ${path}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
    const send = (body, status = 200) =>
      setTimeout(
        () =>
          response
            .writeHead(status, { 'content-type': 'application/json', 'x-request-id': requestId })
            .end(JSON.stringify(body)),
        options.latencyMs,
      )
    if (path === '/v1/auth/oauth2/token')
      return send({
        access_token: 'measure_access'.padEnd(48, 'a'),
        refresh_token: 'measure_refresh'.padEnd(48, 'r'),
        token_type: 'Bearer',
        expires_in: 900,
        scope: infrastructure.DEFAULT_SCOPES.join(' '),
      })
    if (path === '/v1/projects/measure_project' && request.method === 'GET')
      return send({ id: 'measure_project', name: 'measure', createdAt: now, updatedAt: now })
    if (path === '/v1/projects/measure_project/sessions' && request.method === 'POST') {
      sessionActive = true
      return send(operation('create', 'measure_session'), 202)
    }
    if (path.startsWith('/v1/operations/')) return send(operations.get(path.split('/').at(-1)))
    if (path === '/v1/sessions/measure_session' && request.method === 'GET')
      return send(sessionActive ? session : { ...session, normalizedState: 'provisioning' })
    if (path === '/v1/sessions/measure_session/stop' && request.method === 'POST')
      return send(operation('stop', 'measure_session'), 202)
    if (path === '/v1/sessions/measure_session/start' && request.method === 'POST')
      return send(operation('start', 'measure_session'), 202)
    if (path === '/v1/executions/measure_execution/events' && request.method === 'GET') {
      if (!halfway() && !finished()) return send({ data: [], nextCursor: null })
      // Sequences are stable once written: the client drops what it has seen.
      const events = [{ sequence: 0, at: now, kind: 'started', stream: null, message: '' }]
      if (halfway())
        events.push({
          sequence: 1,
          at: now,
          kind: 'stdout',
          stream: 'stdout',
          message: 'measured\n',
        })
      if (finished())
        events.push({ sequence: 2, at: now, kind: 'completed', stream: null, message: '' })
      return send({ data: events, nextCursor: null })
    }
    if (path === '/v1/executions/measure_execution' && request.method === 'GET') {
      return send({
        id: 'measure_execution',
        createdAt: now,
        updatedAt: now,
        sessionId: 'measure_session',
        sandboxId: 'measure_sandbox',
        state: finished() ? 'completed' : 'running',
        command: 'echo measured',
        exitCode: finished() ? 0 : null,
        failureKind: null,
        failure: null,
        truncated: false,
        outputBytes: 0,
        outputLimitBytes: 1048576,
      })
    }
    if (path === '/v1/executions/measure_execution/result' && request.method === 'GET')
      return send({
        kind: 'command',
        exitCode: 0,
        stdout: 'measured\n',
        stderr: '',
        truncated: false,
        outputBytes: 9,
        outputLimitBytes: 1048576,
        encoding: { stdout: 'utf-8', stderr: 'utf-8' },
      })
    if (path === '/v1/sessions/measure_session/executions' && request.method === 'POST') {
      executionStarted = true
      executionCreatedAt = Date.now()
      executionEndsAt = executionCreatedAt + options.durationMs
      return send(
        {
          id: 'measure_execution',
          createdAt: now,
          sessionId: 'measure_session',
          sandboxId: 'measure_sandbox',
        },
        202,
      )
    }
    return send({ error: { code: 'NOT_FOUND', message: 'missing' }, requestId }, 404)

    function operation(action, sessionId) {
      const op = {
        id: `operation_${operations.size}`,
        kind: `session_${action}`,
        createdAt: now,
        updatedAt: now,
        projectId: 'measure_project',
        sessionId,
        state: 'succeeded',
        progress: 100,
        requestId,
        error: null,
        resource: null,
      }
      operations.set(op.id, op)
      return op
    }
  }
  const server = createServer(handler)
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const origin = `http://127.0.0.1:${server.address().port}`
  environment.OCBOX_API_URL = origin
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
  const expiresAt = new Date(Date.now() + 900_000).toISOString()
  await credentials.set(key, {
    tokenType: 'Bearer',
    accessToken: 'measure_access',
    refreshToken: 'measure_refresh',
    expiresAt,
    scopes: infrastructure.DEFAULT_SCOPES,
  })
  await metadataStore.save({
    schemaVersion: 1,
    issuer: origin,
    clientId: infrastructure.DEFAULT_CLIENT_ID,
    scopes: infrastructure.DEFAULT_SCOPES,
    expiresAt,
    identity: key,
    updatedAt: now,
  })
  const warm = async (args) =>
    await execFileAsync(process.execPath, [options.cli, ...args, ...flags], {
      cwd: root,
      env: environment,
      encoding: 'utf8',
      timeout: 60_000,
    })
  await warm(['init', '--json', '--provider', 'ocbox'])
  await warm(['start', '--json'])
  const rows = []
  try {
    for (let run = 1; run <= options.runs; run += 1) {
      counts.clear()
      const startedAt = performance.now()
      const result = await execFileAsync(
        process.execPath,
        [options.cli, 'exec', '--json', ...flags, '--', 'echo', 'measured'],
        {
          cwd: root,
          env: environment,
          encoding: 'utf8',
          timeout: 120_000,
          maxBuffer: 10_000_000,
        },
      )
      const wallMs = performance.now() - startedAt
      const parsed = JSON.parse(result.stdout)
      if (parsed.outcome !== 'remote_result' || parsed.result.exitCode !== 0)
        throw new Error(`unexpected result envelope: ${JSON.stringify(parsed)}`)
      const requests = [...counts.entries()].reduce((sum, [, count]) => sum + count, 0)
      rows.push({
        events: counts.get('GET /v1/executions/measure_execution/events') ?? 0,
        requests,
        run,
        stateReads: counts.get('GET /v1/executions/measure_execution') ?? 0,
        wallMs: Math.round(wallMs),
      })
    }
  } finally {
    server.close()
    await rm(root, { recursive: true, force: true })
  }
  process.stdout.write(
    `duration ${options.durationMs} ms, latency ${options.latencyMs} ms, ${options.runs} runs\n`,
  )
  for (const row of rows)
    process.stdout.write(
      `run ${row.run}: requests ${row.requests} (events ${row.events}, execution reads ${row.stateReads}), wall ${row.wallMs} ms\n`,
    )
  const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
  process.stdout.write(
    `median: requests ${median(rows.map((row) => row.requests))}, wall ${median(rows.map((row) => row.wallMs))} ms\n`,
  )
}

await main()
