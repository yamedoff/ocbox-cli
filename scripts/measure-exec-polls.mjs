#!/usr/bin/env node
/**
 * Measures what one `ocbox exec` costs against a loopback-only mock API: the
 * request count per route and the end-to-end wall time, for a run that ends at
 * a fixed wall time after it is created — the way a real command does.
 *
 * Usage: node scripts/measure-exec-polls.mjs [--cli <path>] [--runs <n>]
 *        [--duration-ms <n>] [--latency-ms <n>] [--chatty [--stdout-every-ms <n>]]
 *
 * The mock answers like the hosted execution service documents. It keeps an
 * event journal and pages it by offset, the way the server's opaque cursor
 * does: a page is at most 100 events from the requested offset and
 * `nextCursor` is the next offset while more events remain, `null` otherwise.
 * Until `--duration-ms` after the execution was created the journal holds only
 * the started event and the execution reads `running`. A stdout event is
 * written at the halfway point so the output path is exercised too, and with
 * `--chatty` one more stdout event is written every `--stdout-every-ms`
 * (default 100 ms) so a command that keeps talking is measured as well. Once
 * that time has passed, the terminal event and the final state are written in
 * the same step, as the server writes them together. Every request is delayed
 * by `--latency-ms`, so a client that polls more slowly pays at most one poll
 * interval of tail latency, not one interval per page.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
/** The server's maximum event page size, from the vendored contract. */
const PAGE_LIMIT = 100

function parseArguments(argv) {
  const options = {
    chatty: false,
    cli: join(repositoryRoot, 'dist', 'index.js'),
    compare: [],
    durationMs: 2_000,
    latencyMs: 50,
    runs: 3,
    stdoutEveryMs: 100,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    const value = () => argv[++index]
    if (argument === '--chatty') options.chatty = true
    else if (argument === '--cli') options.cli = resolve(value())
    else if (argument === '--compare') options.compare.push(resolve(value()))
    else if (argument === '--runs') options.runs = Number(value())
    else if (argument === '--duration-ms') options.durationMs = Number(value())
    else if (argument === '--latency-ms') options.latencyMs = Number(value())
    else if (argument === '--stdout-every-ms') options.stdoutEveryMs = Number(value())
    else throw new Error(`Unknown argument: ${argument}`)
  }
  if (!(options.stdoutEveryMs > 0))
    throw new Error('--stdout-every-ms must be a positive number of milliseconds')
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
  /**
   * The execution's event journal, in sequence order, and the number of
   * chatty stdout events written into it so far. The journal only ever grows:
   * sequences are stable once written, which is what the client's dedup
   * expects of the real journal.
   */
  const journal = []
  let chattyEventsWritten = 0
  const writeEvent = (kind, message) => {
    journal.push({
      sequence: journal.length,
      at: now,
      kind,
      stream: kind === 'stdout' ? 'stdout' : null,
      message,
    })
  }
  /**
   * Appends whatever the journal holds by now: the started event first, the
   * halfway stdout line, the chatty lines that fell due, and finally the
   * terminal event. Growing the journal lazily from the handlers means every
   * request sees the events that were due when it arrived, as the server's
   * journal would.
   */
  const advanceJournal = () => {
    if (!executionStarted) return
    if (journal.length === 0) writeEvent('started', '')
    if (Date.now() >= executionCreatedAt + (executionEndsAt - executionCreatedAt) / 2) {
      if (chattyEventsWritten === 0) {
        writeEvent('stdout', 'measured\n')
        chattyEventsWritten = 1
      } else if (options.chatty) {
        const due = Math.floor((Date.now() - executionCreatedAt) / options.stdoutEveryMs)
        while (chattyEventsWritten < due) {
          chattyEventsWritten += 1
          writeEvent('stdout', `tick ${chattyEventsWritten}\n`)
        }
      }
    }
    if (finished() && journal.at(-1)?.kind !== 'completed') writeEvent('completed', '')
  }
  const pageEvents = (offset, limit) => {
    const bounded = Math.min(Math.max(1, limit), PAGE_LIMIT)
    const data = journal.slice(offset, offset + bounded)
    const nextOffset = offset + data.length
    return { data, nextCursor: nextOffset < journal.length ? String(nextOffset) : null }
  }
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
      advanceJournal()
      const query = new URL(request.url, 'http://127.0.0.1').searchParams
      const offset = Number(query.get('cursor') ?? '0')
      return send(pageEvents(offset, Number(query.get('limit') ?? PAGE_LIMIT)))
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
      journal.length = 0
      chattyEventsWritten = 0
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
  /** One `exec` against the mock, with the request counts it caused. */
  const measureRun = async () => {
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
    return {
      events: counts.get('GET /v1/executions/measure_execution/events') ?? 0,
      requests,
      stateReads: counts.get('GET /v1/executions/measure_execution') ?? 0,
      wallMs: Math.round(wallMs),
    }
  }
  // Interleave the CLIs run by run, so a host that slows down partway through
  // moves every column together instead of burdening one side of the table.
  const clis = [...new Set([options.cli, ...options.compare])]
  const cliLabels = new Map(clis.map((cli) => [cli, relative(process.cwd(), cli)]))
  const rows = []
  try {
    for (let run = 1; run <= options.runs; run += 1) {
      for (const cli of clis) {
        options.cli = cli
        rows.push({ cli, run, ...(await measureRun()) })
      }
    }
  } finally {
    server.close()
    await rm(root, { recursive: true, force: true })
  }
  process.stdout.write(
    `duration ${options.durationMs} ms, latency ${options.latencyMs} ms, ${options.runs} runs${options.chatty ? `, chatty stdout every ${options.stdoutEveryMs} ms` : ''}\n`,
  )
  const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
  for (const cli of clis) {
    const own = rows.filter((row) => row.cli === cli)
    const label = clis.length > 1 ? ` [${cliLabels.get(cli)}]` : ''
    for (const row of own)
      process.stdout.write(
        `run ${row.run}${label}: requests ${row.requests} (events ${row.events}, execution reads ${row.stateReads}), wall ${row.wallMs} ms\n`,
      )
    process.stdout.write(
      `median${label}: requests ${median(own.map((row) => row.requests))}, events ${median(own.map((row) => row.events))}, execution reads ${median(own.map((row) => row.stateReads))}, wall ${median(own.map((row) => row.wallMs))} ms\n`,
    )
  }
}

await main()
