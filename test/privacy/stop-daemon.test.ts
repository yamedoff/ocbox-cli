import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HostedSessionSchema } from '../../src/providers/ocbox/wire.js'
import { stopWarmDaemon } from '../../src/version/startup.js'
import { WarmSessionServer, type WarmSessionProvider } from '../../src/warm/daemon.js'
import { warmSocketPath, type WarmSessionScope } from '../../src/warm/paths.js'
import { hostedSessionFixture } from '../providers/doubles.js'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

class FakeProvider implements WarmSessionProvider {
  async readHostedSession() {
    return HostedSessionSchema.parse(hostedSessionFixture({}))
  }
}

async function startedDaemon(suffix: string, scopeApiUrl = 'https://api.test') {
  const directory = await mkdtemp(join(tmpdir(), `ocbox-stop-${suffix}-`))
  dirs.push(directory)
  const environment: NodeJS.ProcessEnv = {
    DO_NOT_TRACK: '1',
    OCBOX_API_URL: scopeApiUrl,
    OCBOX_PROJECT_ID: 'p',
    XDG_RUNTIME_DIR: directory,
  }
  const stateDirectory = join(directory, 'custom-state')
  const scope: WarmSessionScope = { apiUrl: scopeApiUrl, projectId: 'p', stateDirectory }
  const socketPath = warmSocketPath(scope, { environment, platform: process.platform })
  const server = new WarmSessionServer({
    provider: () => new FakeProvider(),
    socketPath,
    sessionTtlMilliseconds: 60_000,
  })
  await server.listen()
  let closed = false
  void server.closed.then(() => {
    closed = true
  })
  return { environment, server, stateDirectory, stopped: () => closed }
}

describe('stopWarmDaemon', () => {
  it('stops a daemon from the same API and state directory even without a project file', async () => {
    const { environment, stateDirectory, stopped } = await startedDaemon('env')

    await stopWarmDaemon(['--state-dir', stateDirectory], environment)
    await new Promise((resolve) => setTimeout(resolve, 500))

    expect(stopped()).toBe(true)
  })

  it('reads the state directory from OCBOX_STATE_DIR when no flag names one', async () => {
    const { environment, stateDirectory, stopped } = await startedDaemon('env-state')
    const withEnvironmentState = { ...environment, OCBOX_STATE_DIR: stateDirectory }

    await stopWarmDaemon([], withEnvironmentState)
    await new Promise((resolve) => setTimeout(resolve, 500))

    expect(stopped()).toBe(true)
  })

  it('does nothing when background work is on', async () => {
    const { environment, stateDirectory, stopped } = await startedDaemon('allowed')
    const { DO_NOT_TRACK: _ignored, ...withoutSwitch } = environment

    await stopWarmDaemon(['--state-dir', stateDirectory], withoutSwitch)
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(stopped()).toBe(false)
  })

  it('never signals a daemon for a different API', async () => {
    const { environment, stateDirectory, stopped } = await startedDaemon('other-api')
    const otherApi = { ...environment, OCBOX_API_URL: 'https://other.test' }

    await stopWarmDaemon(['--state-dir', stateDirectory], otherApi)
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(stopped()).toBe(false)
  })
})
