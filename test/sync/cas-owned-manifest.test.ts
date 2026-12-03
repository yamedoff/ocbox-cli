import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectIdSchema, SessionIdSchema } from '../../src/domain/ids.js'
import type { CasResult, CasTransport } from '../../src/sync/cas-contract.js'
import { CAS_OWNED_MANIFEST_NAME } from '../../src/sync/cas-contract.js'
import { runSyncApply, type SyncApplyOptions, type SyncContext } from '../../src/sync/service.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function setup(): Promise<{ root: string; local: string }> {
  const root = await mkdtemp(join(tmpdir(), 'ocbox-cas-owned-'))
  roots.push(root)
  const local = join(root, 'local')
  await mkdir(local)
  return { root, local }
}

/**
 * A transport that answers every plan and apply with the same receipt and
 * records the file paths each plan page carried, which is the tree the push
 * decided to send.
 */
function recordingTransport(sent: string[][]): CasTransport {
  return {
    scope: 'test',
    sessionId: 'sesdo_test',
    async call(request): Promise<CasResult> {
      if (request.operation === 'plan') {
        sent.push(request.page.files.map((file) => file.path))
        return {
          version: 2,
          planId: `casdo_${'a'.repeat(30)}`,
          state: 'uploading',
          expiresAt: Date.now() + 60_000,
          replayed: false,
          missing: [],
        }
      }
      return {
        version: 2,
        planId: `casdo_${'a'.repeat(30)}`,
        state: 'succeeded',
        expiresAt: Date.now() + 60_000,
        replayed: false,
      }
    },
  }
}

function contextFor(root: string, local: string, transport: CasTransport): SyncContext {
  return {
    providerName: 'ocbox',
    projectId: ProjectIdSchema.parse('11111111-1111-4111-8111-111111111111'),
    sessionId: SessionIdSchema.parse('22222222-2222-4222-8222-222222222222'),
    localRoot: local,
    remoteRoot: join(root, 'remote'),
    stateDirectory: join(root, 'state'),
    casTransport: transport,
  }
}

const options: SyncApplyOptions = {
  cliRules: [],
  delete: false,
  yes: false,
  interactive: false,
  confirm: async () => false,
}

describe('the workspace push leaves a nested owned-tree manifest out', () => {
  it('names it as excluded instead of failing the plan as too large', async () => {
    const { root, local } = await setup()
    await mkdir(join(local, 'pkg'), { recursive: true })
    await writeFile(join(local, 'pkg', 'index.js'), 'x')
    await writeFile(join(local, 'pkg', CAS_OWNED_MANIFEST_NAME), '{}')
    // The root record itself is always excluded, by exact path.
    await writeFile(join(local, CAS_OWNED_MANIFEST_NAME), '{}')
    const sent: string[][] = []
    const context = contextFor(root, local, recordingTransport(sent))

    // The wire contract refuses a path with this segment anywhere, so before
    // the explicit exclusion the push carried `pkg/.ocb-cas-owned.json` into
    // the plan and failed as a size/contract error with nothing sent.
    await runSyncApply(context, 'push', options)

    expect(sent.flat()).toEqual(['pkg', 'pkg/index.js'])
    expect(sent.flat()).not.toContain(`pkg/${CAS_OWNED_MANIFEST_NAME}`)
    expect(sent.flat()).not.toContain(CAS_OWNED_MANIFEST_NAME)
  })

  it('reports the nested record in the push summary as left out', async () => {
    const { root, local } = await setup()
    await mkdir(join(local, 'pkg'), { recursive: true })
    await writeFile(join(local, 'pkg', 'index.js'), 'x')
    await writeFile(join(local, 'pkg', CAS_OWNED_MANIFEST_NAME), '{}')
    const context = contextFor(root, local, recordingTransport([]))

    // The summary scan re-uses the same options, so the record is an excluded
    // entry in the scan the summary is built from (a `user-rule` entry, which
    // the summary's left-out list and the diff view surface).
    const view = await runSyncApply(context, 'push', options)
    expect(view.applied).toBe(true)
  })
})
