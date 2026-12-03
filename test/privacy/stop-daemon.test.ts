import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_PROJECT_CONFIG } from '../../src/cli/runtime.js'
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

async function startedDaemon(
  suffix: string,
  scopeApiUrl = 'https://api.test',
  options: { readonly projectId?: string; readonly projectFromEnvironment?: boolean } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), `ocbox-stop-${suffix}-`))
  dirs.push(directory)
  const projectId = options.projectId ?? 'p'
  const environment: NodeJS.ProcessEnv = {
    DO_NOT_TRACK: '1',
    OCBOX_API_URL: scopeApiUrl,
    XDG_RUNTIME_DIR: directory,
    ...(options.projectFromEnvironment === false ? {} : { OCBOX_PROJECT_ID: projectId }),
  }
  const stateDirectory = join(directory, 'custom-state')
  const scope: WarmSessionScope = { apiUrl: scopeApiUrl, projectId, stateDirectory }
  const socketPath = warmSocketPath(scope, { environment, platform: process.platform })
  const server = new WarmSessionServer({
    provider: () => new FakeProvider(),
    socketPath,
    // Windows publishes the daemon's pipe and secret in the state directory,
    // so the server needs the same one the client will use.
    stateDirectory,
    sessionTtlMilliseconds: 60_000,
  })
  await server.listen()
  let closed = false
  void server.closed.then(() => {
    closed = true
  })
  return { directory, environment, server, stateDirectory, stopped: () => closed }
}

/** Writes a project file that saves `projectId`, naming no provider secrets. */
async function projectFile(directory: string, projectId: string): Promise<string> {
  const path = join(directory, 'opencloudbox.toml')
  await writeFile(
    path,
    `${DEFAULT_PROJECT_CONFIG.replace('schemaVersion = 1', `schemaVersion = 1\nprojectId = "${projectId}"`)}`,
  )
  return path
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

  it('resolves the project ID from the project file, like a command does', async () => {
    const { directory, environment, stateDirectory, stopped } = await startedDaemon(
      'toml',
      undefined,
      {
        projectFromEnvironment: false,
      },
    )
    const config = await projectFile(directory, 'p')

    await stopWarmDaemon(['--config', config, '--state-dir', stateDirectory], environment)
    await new Promise((resolve) => setTimeout(resolve, 500))

    expect(stopped()).toBe(true)
  })

  it('prefers --project over the project file', async () => {
    const { directory, environment, stateDirectory, stopped } = await startedDaemon(
      'flag-wins',
      undefined,
      {
        projectFromEnvironment: false,
      },
    )
    const config = await projectFile(directory, 'from-file')

    await stopWarmDaemon(
      ['--config', config, '--project', 'p', '--state-dir', stateDirectory],
      environment,
    )
    await new Promise((resolve) => setTimeout(resolve, 500))

    expect(stopped()).toBe(true)
  })

  it('leaves a daemon alone when the project file saves a different project', async () => {
    const { directory, environment, stateDirectory, stopped } = await startedDaemon(
      'toml-other',
      undefined,
      { projectFromEnvironment: false },
    )
    const config = await projectFile(directory, 'another-project')

    await stopWarmDaemon(['--config', config, '--state-dir', stateDirectory], environment)
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(stopped()).toBe(false)
  })

  it('leaves the daemon alone when there is no project file at all', async () => {
    const { directory, environment, stateDirectory, stopped } = await startedDaemon(
      'toml-missing',
      undefined,
      { projectFromEnvironment: false },
    )

    await stopWarmDaemon(
      ['--config', join(directory, 'missing.toml'), '--state-dir', stateDirectory],
      environment,
    )
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(stopped()).toBe(false)
  })

  it('prefers OCBOX_PROJECT_ID over the project file', async () => {
    const { directory, environment, stateDirectory, stopped } = await startedDaemon('env-wins')
    const config = await projectFile(directory, 'from-file')

    await stopWarmDaemon(['--config', config, '--state-dir', stateDirectory], environment)
    await new Promise((resolve) => setTimeout(resolve, 500))

    expect(stopped()).toBe(true)
  })

  it('reads opencloudbox.toml from the working directory when no --config names one', async () => {
    const { directory, environment, stateDirectory, stopped } = await startedDaemon(
      'toml-cwd',
      undefined,
      { projectFromEnvironment: false },
    )
    await projectFile(directory, 'p')

    // Commands resolve a relative --config (and the default) against the
    // working directory; the daemon stop must read the same file.
    const previous = process.cwd()
    try {
      process.chdir(directory)
      await stopWarmDaemon(['--state-dir', stateDirectory], environment)
    } finally {
      process.chdir(previous)
    }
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
