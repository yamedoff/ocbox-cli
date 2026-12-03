import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseProjectConfig } from '../../src/config/index.js'
import {
  backgroundWorkAllowed,
  doNotTrackRequested,
  privacyConfigDisablesBackground,
} from '../../src/privacy/do-not-track.js'
import { HostedSessionSchema } from '../../src/providers/ocbox/wire.js'
import { checkCliVersionGate, resetVersionGate } from '../../src/version/gate.js'
import {
  invocationRequestsService,
  runStartupVersionGate,
  startStartupVersionGate,
  versionGateSkipped,
} from '../../src/version/startup.js'
import { WarmSessionClient } from '../../src/warm/client.js'
import { WarmSessionServer, type WarmSessionProvider } from '../../src/warm/daemon.js'
import { warmSocketPath, type WarmSessionScope } from '../../src/warm/paths.js'
import { hostedSessionFixture } from '../providers/doubles.js'

const directories: string[] = []
const servers: Array<WarmSessionServer | Server> = []

afterEach(async () => {
  resetVersionGate()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await Promise.all(
    servers
      .splice(0)
      .map((server) =>
        'close' in server && server.constructor.name === 'WarmSessionServer'
          ? (server as WarmSessionServer).close()
          : new Promise<void>((resolve) => (server as Server).close(() => resolve())),
      ),
  )
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
  )
})

// ---------------------------------------------------------------------------
// The shared switch
// ---------------------------------------------------------------------------

describe('DO_NOT_TRACK / OCBOX_TELEMETRY', () => {
  it('is off by default', () => {
    expect(doNotTrackRequested({})).toBe(false)
    expect(backgroundWorkAllowed({ environment: {} })).toBe(true)
  })

  it('follows the DO_NOT_TRACK convention: any non-empty value opts out', () => {
    expect(doNotTrackRequested({ DO_NOT_TRACK: '1' })).toBe(true)
    expect(doNotTrackRequested({ DO_NOT_TRACK: 'true' })).toBe(true)
    expect(doNotTrackRequested({ DO_NOT_TRACK: 'anything' })).toBe(true)
    // An explicit "off" is the one way to say "I know, keep going".
    expect(doNotTrackRequested({ DO_NOT_TRACK: '0' })).toBe(false)
    expect(doNotTrackRequested({ DO_NOT_TRACK: 'false' })).toBe(false)
    expect(doNotTrackRequested({ DO_NOT_TRACK: '   ' })).toBe(false)
  })

  it('reads the same value set in the CLI-specific spelling', () => {
    for (const off of ['0', 'false', 'off', 'no', 'OFF', ' No ']) {
      expect(doNotTrackRequested({ OCBOX_TELEMETRY: off })).toBe(true)
    }
    for (const on of ['1', 'true', 'on', 'yes']) {
      expect(doNotTrackRequested({ OCBOX_TELEMETRY: on })).toBe(false)
    }
    // Not set and set to nothing both leave the default (on) in place.
    expect(doNotTrackRequested({ OCBOX_TELEMETRY: '' })).toBe(false)
    expect(doNotTrackRequested({ OCBOX_TELEMETRY: '   ' })).toBe(false)
  })

  it('lets DO_NOT_TRACK win over an explicit OCBOX_TELEMETRY=1', () => {
    expect(doNotTrackRequested({ DO_NOT_TRACK: '1', OCBOX_TELEMETRY: '1' })).toBe(true)
    expect(doNotTrackRequested({ DO_NOT_TRACK: 'yes', OCBOX_TELEMETRY: 'yes' })).toBe(true)
    // A lone "off" in the standard variable falls through: the CLI-specific
    // variable still gets to speak, and its "off" is the one that counts.
    expect(doNotTrackRequested({ DO_NOT_TRACK: '0', OCBOX_TELEMETRY: '0' })).toBe(true)
    expect(doNotTrackRequested({ DO_NOT_TRACK: 'false', OCBOX_TELEMETRY: 'off' })).toBe(true)
    // With nothing below it, a standard-variable "off" is the final answer.
    expect(doNotTrackRequested({ DO_NOT_TRACK: '0', OCBOX_TELEMETRY: '1' })).toBe(false)
    expect(doNotTrackRequested({ DO_NOT_TRACK: '0' })).toBe(false)
  })

  it('reads the project file setting and lets it disable background work', () => {
    expect(privacyConfigDisablesBackground({ background: false })).toBe(true)
    expect(privacyConfigDisablesBackground({ background: true })).toBe(false)
    expect(privacyConfigDisablesBackground(undefined)).toBe(false)
    expect(backgroundWorkAllowed({ environment: {}, settings: { background: false } })).toBe(false)
    expect(backgroundWorkAllowed({ environment: {}, settings: { background: true } })).toBe(true)
  })

  it('applies the documented precedence to the three layers together', () => {
    // One row per README precedence case: the first layer that answers decides,
    // with DO_NOT_TRACK's false words meaning "not an answer".
    const rows: Array<[NodeJS.ProcessEnv, { background: boolean }, boolean]> = [
      // 4. Nothing set: on.
      [{}, { background: true }, true],
      // 3. Only the project file speaks.
      [{}, { background: false }, false],
      // 2. OCBOX_TELEMETRY answers either way, over the project file.
      [{ OCBOX_TELEMETRY: '0' }, { background: true }, false],
      [{ OCBOX_TELEMETRY: '1' }, { background: false }, true],
      // 1. DO_NOT_TRACK saying "on" turns background work off, whatever is below.
      [{ DO_NOT_TRACK: '1' }, { background: true }, false],
      [{ DO_NOT_TRACK: 'yes', OCBOX_TELEMETRY: '1' }, { background: true }, false],
      // 1. DO_NOT_TRACK's false words are not an answer: fall through.
      [{ DO_NOT_TRACK: '0', OCBOX_TELEMETRY: '0' }, { background: true }, false],
      [{ DO_NOT_TRACK: 'off', OCBOX_TELEMETRY: '1' }, { background: false }, true],
      [{ DO_NOT_TRACK: '0' }, { background: false }, false],
      [{ DO_NOT_TRACK: 'no' }, { background: true }, true],
    ]
    for (const [environment, settings, expected] of rows) {
      expect(
        backgroundWorkAllowed({ environment, settings }),
        JSON.stringify({ environment, settings }),
      ).toBe(expected)
    }
  })

  it('leaves the startup version gate to the two variables alone', () => {
    // The project-file switch governs the warm daemon only: the gate is decided
    // from the environment before any project file is read, so a combined
    // environment-only answer is exactly what governs it. These pins keep a
    // future change from folding the project setting into the gate.
    expect(versionGateSkipped(['sync', 'diff'], {})).toBe(false)
    expect(versionGateSkipped(['sync', 'diff'], { DO_NOT_TRACK: '1' })).toBe(true)
    expect(versionGateSkipped(['sync', 'diff'], { OCBOX_TELEMETRY: '0' })).toBe(true)
  })
})

describe('project file [privacy] table', () => {
  const base = `schemaVersion = 1

[provider]
name = "fake"
runtimeClass = "container"
region = "local"

[sandbox]
operatingSystem = "linux"
architecture = "x86_64"
environmentName = "development"
image = { kind = "template", reference = "fake-node-24" }

[sandbox.resources]
cpuMillicores = 1000
memoryBytes = 2147483648
diskBytes = 10737418240

[network]
egress = "open"
allowedHosts = []
directInbound = "blocked"
previews = "authenticated_only"

[lifecycle]

[source]
kind = "none"

[env]
`

  it('accepts an omitted table, background = true and background = false', () => {
    expect(parseProjectConfig(base).privacy).toBeUndefined()
    expect(parseProjectConfig(`${base}[privacy]\nbackground = true\n`).privacy).toEqual({
      background: true,
    })
    expect(parseProjectConfig(`${base}[privacy]\nbackground = false\n`).privacy).toEqual({
      background: false,
    })
  })

  it('rejects an unknown key inside [privacy]', () => {
    expect(() => parseProjectConfig(`${base}[privacy]\nunknown = true\n`)).toThrow()
  })
})

// ---------------------------------------------------------------------------
// The warm-session daemon (the only background process the CLI can start)
// ---------------------------------------------------------------------------

function sessionFixture() {
  return HostedSessionSchema.parse(hostedSessionFixture({}))
}

class FakeProvider implements WarmSessionProvider {
  async readHostedSession(_hostedSessionId: string) {
    return sessionFixture()
  }
}

async function scopeFor(suffix: string): Promise<{
  directory: string
  environment: NodeJS.ProcessEnv
  scope: WarmSessionScope
  socketPath: string
}> {
  const directory = await mkdtemp(join(tmpdir(), 'ocbox-privacy-'))
  directories.push(directory)
  const environment: NodeJS.ProcessEnv = { XDG_RUNTIME_DIR: directory }
  const scope: WarmSessionScope = {
    apiUrl: 'https://api.test',
    projectId: `hosted_project_${suffix}`,
    stateDirectory: join(directory, 'state'),
  }
  return {
    directory,
    environment,
    scope,
    socketPath: warmSocketPath(scope, {
      environment,
      platform: process.platform,
      userId: 4321,
    }),
  }
}

function countingClient(
  scope: WarmSessionScope,
  environment: NodeJS.ProcessEnv,
  socketPath: string,
  privacy?: { background?: boolean },
): { client: WarmSessionClient; spawns: () => number } {
  let spawns = 0
  const client = new WarmSessionClient({
    ...scope,
    daemonEntry: '/tmp/ocbox-warm-daemon.js',
    daemonEntryExists: () => true,
    environment,
    platform: process.platform,
    socketPath,
    spawn: () => {
      spawns += 1
      return { unref: () => undefined }
    },
    privacy,
  })
  return { client, spawns: () => spawns }
}

describe('the privacy switch stops the warm-session daemon', () => {
  it('starts the daemon with no switch set', async () => {
    const { environment, scope, socketPath } = await scopeFor('baseline')
    const { client, spawns } = countingClient(scope, environment, socketPath)

    await expect(client.get('ses_000000000000000000000000')).resolves.toBeNull()
    expect(spawns()).toBe(1)
  })

  it.each([
    ['DO_NOT_TRACK', { DO_NOT_TRACK: '1' }],
    ['OCBOX_TELEMETRY', { OCBOX_TELEMETRY: '0' }],
  ])('starts no daemon when %s turns background work off', async (_name, setting) => {
    const { environment, scope, socketPath } = await scopeFor(_name)
    const { client, spawns } = countingClient(scope, { ...environment, ...setting }, socketPath)

    await expect(client.get('ses_000000000000000000000000')).resolves.toBeNull()
    expect(spawns()).toBe(0)
  })

  it('starts no daemon when the project file sets background = false', async () => {
    const { environment, scope, socketPath } = await scopeFor('config')
    const { client, spawns } = countingClient(scope, environment, socketPath, { background: false })

    await expect(client.get('ses_000000000000000000000000')).resolves.toBeNull()
    expect(spawns()).toBe(0)
  })

  it('stops a daemon left behind by an earlier command', async () => {
    const { environment, scope, socketPath } = await scopeFor('shutdown')
    const server = new WarmSessionServer({
      provider: () => new FakeProvider(),
      socketPath,
      // Windows publishes the daemon's pipe and secret in the state directory,
      // so the server needs the same one the client will use.
      stateDirectory: scope.stateDirectory,
      sessionTtlMilliseconds: 60_000,
    })
    await server.listen()
    servers.push(server)

    const { client } = countingClient(scope, environment, socketPath)
    await client.stopDaemon()
    await expect(server.closed).resolves.toBeUndefined()
  })

  it('is a no-op when no daemon is running', async () => {
    const { environment, scope, socketPath } = await scopeFor('noop')
    const { client, spawns } = countingClient(scope, environment, socketPath)

    await expect(client.stopDaemon()).resolves.toBeUndefined()
    // Asking an absent daemon to stop must never start one.
    expect(spawns()).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// The startup version gate is a product check, not telemetry
// ---------------------------------------------------------------------------

/** A stub API on loopback that counts the requests it receives. */
async function stubApi(): Promise<{ url: string; requests: () => number }> {
  let count = 0
  const handler = (_request: IncomingMessage, response: ServerResponse): void => {
    count += 1
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ minCliVersion: '0.0.1' }))
  }
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { requests: () => count, url: `http://127.0.0.1:${address.port}` }
}

describe('startup version gate under the privacy switch', () => {
  it('runs beside a normal command and contacts only the configured API', async () => {
    const api = await stubApi()
    await runStartupVersionGate(['status', '--api-url', api.url])
    expect(api.requests()).toBe(1)
  })

  it('skips the gate for a bare help invocation', async () => {
    const api = await stubApi()
    await runStartupVersionGate(['--help', '--api-url', api.url])
    expect(api.requests()).toBe(0)
  })

  it('skips the gate for a bare, unrecognised invocation when background work is off', async () => {
    const api = await stubApi()
    vi.stubEnv('DO_NOT_TRACK', '1')

    expect(versionGateSkipped(['bogus-command', '--api-url', api.url], process.env)).toBe(true)
    expect(startStartupVersionGate(['bogus-command', '--api-url', api.url])).toBeUndefined()
    // Give a request started by mistake time to land before counting.
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(api.requests()).toBe(0)
  })

  it.each([
    'status',
    'sizes',
    'exec',
    'start',
    'update',
    'environment',
    'project',
    'preview',
    'agent',
    'auth',
  ])('keeps the gate for `%s`, a command that exists to call the service', (command) => {
    vi.stubEnv('DO_NOT_TRACK', '1')
    expect(invocationRequestsService([command])).toBe(true)
    expect(versionGateSkipped([command], process.env)).toBe(false)
  })

  it.each(['init', 'sync', 'help', 'bogus-command'])(
    'skips the background gate for local-only `%s` when background work is off',
    (command) => {
      vi.stubEnv('DO_NOT_TRACK', '1')
      expect(invocationRequestsService([command])).toBe(false)
      expect(versionGateSkipped([command], process.env)).toBe(true)
    },
  )

  it('keeps the explicit update check a user request', async () => {
    vi.stubEnv('DO_NOT_TRACK', '1')
    expect(invocationRequestsService(['update', '--check'])).toBe(true)
    expect(versionGateSkipped(['update', '--check'], process.env)).toBe(false)
  })

  it('still disables the gate through the test-harness switch', () => {
    expect(versionGateSkipped(['status'], { OCBOX_DISABLE_VERSION_GATE: '1' })).toBe(true)
  })

  it('still refuses an outdated CLI through the gate itself', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ minCliVersion: '9.0.0' }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        }),
    )
    const result = await checkCliVersionGate({
      apiUrl: 'https://api.example.test',
      currentVersion: '0.1.0',
      fetch,
    })
    expect(result.status).toBe('outdated')
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
