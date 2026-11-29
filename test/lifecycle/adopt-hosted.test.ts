import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_PROJECT_CONFIG } from '../../src/cli/runtime.js'
import { parseProjectConfig } from '../../src/config/index.js'
import { ProjectIdSchema } from '../../src/contracts.js'
import { LifecycleService, LifecycleStore } from '../../src/lifecycle/index.js'
import { ProviderRegistry } from '../../src/providers/index.js'
import { OcboxSandboxProvider } from '../../src/providers/ocbox/provider.js'
import {
  HOSTED_PROJECT,
  HOSTED_SANDBOX,
  hostedSessionFixture,
  jsonResponse,
  LOCAL_IDS,
  seededApi,
} from '../providers/doubles.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

const PROJECT_ID = ProjectIdSchema.parse(LOCAL_IDS.project)
const CONFIG = parseProjectConfig(
  DEFAULT_PROJECT_CONFIG.replace(
    'name = "fake"\nruntimeClass = "container"\nregion = "local"',
    'name = "ocbox"',
  ),
)
const MCP_BOX = 'ses_mcp0123456789'

async function service(sessionBody: Record<string, unknown> | number = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'ocbox-adopt-'))
  directories.push(directory)
  let reads = 0
  const { api } = await seededApi((input) => {
    const path = new URL(String(input)).pathname
    if (path === `/v1/sessions/${MCP_BOX}`) {
      reads += 1
      if (typeof sessionBody === 'number')
        return Promise.resolve(jsonResponse({ error: { code: 'not_found' } }, sessionBody))
      return Promise.resolve(jsonResponse(hostedSessionFixture({ id: MCP_BOX, ...sessionBody })))
    }
    return Promise.resolve(jsonResponse({ id: HOSTED_PROJECT }))
  })
  let counter = 0
  const createId = () => `aaaaaaaa-aaaa-4aaa-8aaa-${String(++counter).padStart(12, '0')}`
  const provider = new OcboxSandboxProvider({
    api,
    hostedProjectId: HOSTED_PROJECT,
    mappingScope: () => Promise.resolve('login-scope'),
    createId,
  })
  const make = () =>
    new LifecycleService({
      config: CONFIG,
      projectId: PROJECT_ID,
      store: new LifecycleStore(directory, PROJECT_ID),
      registry: new ProviderRegistry().register('ocbox', () => provider),
      createId,
    })
  return { make, reads: () => reads, directory }
}

describe('ocbox use with a hosted box id', () => {
  it('adopts a box created elsewhere and selects it', async () => {
    const { make, directory } = await service()
    const view = await make().use(MCP_BOX)
    expect(view.selected).toBe(true)
    expect(view.session.state).toBe('active')
    expect(view.sandbox?.providerSandboxId).toBe(HOSTED_SANDBOX)
    const state = await new LifecycleStore(directory, PROJECT_ID).load()
    expect(state.activeSessionId).toBe(view.session.id)
    const mapping = Object.values(state.hostedMappings['login-scope'] ?? {})
    expect(mapping).toEqual([
      expect.objectContaining({ hostedSessionId: MCP_BOX, localSessionId: view.session.id }),
    ])
  })

  it('selects the existing local Session when the box is already linked', async () => {
    const { make, reads } = await service()
    const first = await make().use(MCP_BOX)
    const second = await make().use(MCP_BOX)
    expect(second.session.id).toBe(first.session.id)
    expect(reads()).toBe(1)
  })

  it('adopts a stopped box as a stopped Session', async () => {
    const stopped = hostedSessionFixture({ id: MCP_BOX })
    const sandboxes = (stopped['sandboxes'] as Record<string, unknown>[]).map((binding) => ({
      ...binding,
      state: 'stopped',
    }))
    const { make } = await service({ normalizedState: 'stopped', sandboxes })
    expect((await make().use(MCP_BOX)).session.state).toBe('stopped')
  })

  it('refuses a box of another project and a missing box without writing state', async () => {
    const foreign = await service({ projectId: 'proj_other' })
    await expect(foreign.make().use(MCP_BOX)).rejects.toBeDefined()
    expect((await new LifecycleStore(foreign.directory, PROJECT_ID).load()).activeSessionId).toBe(
      null,
    )
    const missing = await service(404)
    await expect(missing.make().use(MCP_BOX)).rejects.toMatchObject({ code: 'SANDBOX_NOT_FOUND' })
  })
})
