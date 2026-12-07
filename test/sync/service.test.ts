import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { ProjectIdSchema, SessionIdSchema, UtcTimestampSchema } from '../../src/contracts.js'
import { OcboxError } from '../../src/errors/index.js'
import { OutputWriter } from '../../src/output/index.js'
import { ExclusiveFileLock } from '../../src/state/exclusive-file-lock.js'
import { createVerifiedBaseline } from '../../src/sync/baseline.js'
import type { CasResult, CasTransport } from '../../src/sync/cas-contract.js'
import { cliRules } from '../../src/sync/ignore-rules.js'
import { scanSourceManifest } from '../../src/sync/manifest.js'
import {
  renderSyncApplied,
  renderSyncPlan,
  runSyncApply,
  runSyncDiff,
  runSyncRecover,
  type SyncApplyOptions,
  type SyncApplyView,
  type SyncContext,
} from '../../src/sync/service.js'

/**
 * One base directory per test file rather than one per root. The local transfer
 * adapter keeps its journal in `<parent>/.<target>.ocbox-sync-state`, a sibling
 * of the target, so a per-root temp directory leaves a state directory behind
 * in the system temp folder on every run. Placing every root under one base
 * makes cleanup a single recursive remove and keeps the adapter state inside
 * it. The base is created under `tmpdir()` with a fixed prefix and removed in
 * afterAll, so a crashed worker still names what it left.
 */
let base = ''
async function discardBase(): Promise<void> {
  const directory = base
  base = ''
  if (directory) await rm(directory, { force: true, recursive: true })
}
async function root(): Promise<string> {
  if (base === '') base = await mkdtemp(join(tmpdir(), 'ocbox-sync-suite-'))
  return mkdtemp(join(base, 'root-'))
}
afterAll(async () => {
  await discardBase()
})

/** Mirrors the per-root baseline directory without importing a private helper. */
function baselineDirectory(stateDirectory: string, localRoot: string): string {
  const key = createHash('sha256')
    .update(JSON.stringify(['baseline', localRoot]))
    .digest('hex')
  return join(stateDirectory, 'sync', PROJECT_ID, SESSION_ID, 'baseline', key)
}
afterEach(async () => {
  await discardBase()
})

class MemoryStream {
  isTTY = false
  value = ''

  write(chunk: string): void {
    this.value += chunk
  }
}

const PROJECT_ID = ProjectIdSchema.parse('11111111-1111-4111-8111-111111111111')
const SESSION_ID = SessionIdSchema.parse('22222222-2222-4222-8222-222222222222')

async function context(localRoot: string, remoteRoot: string): Promise<SyncContext> {
  const stateDirectory = await root()
  return {
    providerName: 'fake',
    projectId: PROJECT_ID,
    sessionId: SESSION_ID,
    stateDirectory,
    localRoot,
    remoteRoot,
  }
}

function applyOptions(overrides: Partial<SyncApplyOptions> = {}): SyncApplyOptions {
  return {
    cliRules: [],
    delete: false,
    yes: false,
    interactive: false,
    confirm: async () => false,
    ...overrides,
  }
}

async function pair(): Promise<{ context: SyncContext; local: string; remote: string }> {
  const local = await root()
  const remote = await root()
  return { context: await context(local, remote), local, remote }
}

async function runFailure(promise: Promise<unknown>): Promise<OcboxError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(OcboxError)
    return error as OcboxError
  }
  throw new Error('Expected the sync operation to fail')
}

function hash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

describe('sync service', () => {
  it('applies a first push, persists a baseline, and is idempotent', async () => {
    const { context: sync, local, remote } = await pair()
    await writeFile(join(local, 'value.txt'), 'content')
    await mkdir(join(local, 'nested'))
    await writeFile(join(local, 'nested', 'deep.txt'), 'deep')

    const first = await runSyncApply(sync, 'push', applyOptions())
    expect(first.applied).toBe(true)
    expect(first.firstSync).toBe(true)
    expect(await readFile(join(remote, 'value.txt'), 'utf8')).toBe('content')
    expect(await readFile(join(remote, 'nested', 'deep.txt'), 'utf8')).toBe('deep')

    const second = await runSyncApply(sync, 'push', applyOptions())
    expect(second.applied).toBe(false)
    expect(second.operations).toEqual([])
  })

  it('preserves excluded target-side material through push and pull', async () => {
    const { context: sync, local, remote } = await pair()
    await writeFile(join(local, '.env'), 'LOCAL_SECRET=1')
    await writeFile(join(local, 'value.txt'), 'v1')
    await runSyncApply(sync, 'push', applyOptions())
    // Excluded material already on the target side is invisible to the planner
    // yet must survive a whole-root replacement without any deletion gate.
    await mkdir(join(remote, '.git'))
    await writeFile(join(remote, 'vcs-head'), 'head', { flag: 'a' })
    await writeFile(join(remote, '.git', 'HEAD'), 'ref: refs/heads/main')
    await writeFile(join(remote, '.env'), 'REMOTE_SECRET=1')
    await writeFile(join(remote, 'value.txt'), 'v2')

    const pulled = await runSyncApply(sync, 'pull', applyOptions())
    expect(pulled.applied).toBe(true)
    expect(await readFile(join(local, 'value.txt'), 'utf8')).toBe('v2')

    await writeFile(join(local, 'value.txt'), 'v3')
    await runSyncApply(sync, 'push', applyOptions())
    expect(await readFile(join(remote, 'value.txt'), 'utf8')).toBe('v3')
    expect(await readFile(join(remote, '.env'), 'utf8')).toBe('REMOTE_SECRET=1')
    expect(await readFile(join(remote, '.git', 'HEAD'), 'utf8')).toBe('ref: refs/heads/main')
    // A later pull must also keep the locally excluded material.
    await writeFile(join(remote, 'value.txt'), 'v4')
    await runSyncApply(sync, 'pull', applyOptions())
    expect(await readFile(join(local, 'value.txt'), 'utf8')).toBe('v4')
    expect(await readFile(join(local, '.env'), 'utf8')).toBe('LOCAL_SECRET=1')
  })

  it('keeps diff non-mutating while reporting a local modification', async () => {
    const { context: sync, local, remote } = await pair()
    await writeFile(join(local, 'value.txt'), 'v1')
    await runSyncApply(sync, 'push', applyOptions())
    await writeFile(join(local, 'value.txt'), 'v2')

    const diff = await runSyncDiff(sync, { cliRules: [] })
    expect(diff.modifications).toEqual([{ side: 'local', kind: 'modification', path: 'value.txt' }])
    expect(await readFile(join(remote, 'value.txt'), 'utf8')).toBe('v1')
    expect(await readFile(join(local, 'value.txt'), 'utf8')).toBe('v2')
  })

  it('pulls a remote-only modification into the local target', async () => {
    const { context: sync, local, remote } = await pair()
    await writeFile(join(local, 'value.txt'), 'v1')
    await runSyncApply(sync, 'push', applyOptions())
    await writeFile(join(remote, 'value.txt'), 'remote-v2')

    const result = await runSyncApply(sync, 'pull', applyOptions())
    expect(result.applied).toBe(true)
    expect(result.modifications).toEqual([
      { side: 'remote', kind: 'modification', path: 'value.txt' },
    ])
    expect(await readFile(join(local, 'value.txt'), 'utf8')).toBe('remote-v2')
  })

  it('fails closed on a both-sides change and preserves both copies', async () => {
    const { context: sync, local, remote } = await pair()
    await writeFile(join(local, 'value.txt'), 'v1')
    await runSyncApply(sync, 'push', applyOptions())
    await writeFile(join(local, 'value.txt'), 'local-change')
    await writeFile(join(remote, 'value.txt'), 'remote-change')

    const error = await runFailure(runSyncApply(sync, 'push', applyOptions()))
    expect(error.code).toBe('SYNC_CONFLICT')
    expect(await readFile(join(local, 'value.txt'), 'utf8')).toBe('local-change')
    expect(await readFile(join(remote, 'value.txt'), 'utf8')).toBe('remote-change')
  })

  it('requires --delete and either confirmation or --yes for deletions', async () => {
    const { context: sync, local, remote } = await pair()
    await writeFile(join(local, 'remove.txt'), 'remove me')
    await writeFile(join(local, 'keep.txt'), 'keep')
    await runSyncApply(sync, 'push', applyOptions())
    await rm(join(local, 'remove.txt'))

    const refused = await runFailure(runSyncApply(sync, 'push', applyOptions()))
    expect(refused.code).toBe('SYNC_CONFLICT')
    expect(await readFile(join(remote, 'remove.txt'), 'utf8')).toBe('remove me')

    const nonTty = await runFailure(
      runSyncApply(sync, 'push', applyOptions({ delete: true, interactive: false })),
    )
    expect(nonTty.code).toBe('SYNC_CONFLICT')

    const declined = await runFailure(
      runSyncApply(
        sync,
        'push',
        applyOptions({ delete: true, interactive: true, confirm: async () => false }),
      ),
    )
    expect(declined.code).toBe('SYNC_CONFLICT')

    const applied = await runSyncApply(sync, 'push', applyOptions({ delete: true, yes: true }))
    expect(applied.applied).toBe(true)
    await expect(readFile(join(remote, 'remove.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(remote, 'keep.txt'), 'utf8')).toBe('keep')
  })

  it('never transfers built-in secret exclusions but reports them from diff', async () => {
    const { context: sync, local, remote } = await pair()
    await writeFile(join(local, '.env.local'), 'SECRET=1')
    await mkdir(join(local, 'node_modules'))
    await writeFile(join(local, 'node_modules', 'dep.js'), 'dep')
    await writeFile(join(local, 'app.js'), 'app')

    const diff = await runSyncDiff(sync, { cliRules: [] })
    expect(diff.excluded.map((entry) => entry.reason)).toContain('secret-environment')
    expect(diff.excluded.map((entry) => entry.reason)).toContain('dependency-cache')

    await runSyncApply(sync, 'push', applyOptions())
    await expect(readFile(join(remote, '.env.local'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(remote, 'node_modules', 'dep.js'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await readFile(join(remote, 'app.js'), 'utf8')).toBe('app')
  })

  it('names the excluded dependency folders and the install step after a push', async () => {
    const { context: sync, local, remote } = await pair()
    await mkdir(join(local, 'node_modules'))
    await writeFile(join(local, 'node_modules', 'dep.js'), 'dep')
    await mkdir(join(local, '.next'))
    await writeFile(join(local, '.next', 'cache.js'), 'cache')
    await writeFile(join(local, 'package-lock.json'), '{"lockfileVersion":3}')
    await writeFile(join(local, 'app.js'), 'app')

    const result = await runSyncApply(sync, 'push', applyOptions())
    const stdout = new MemoryStream()
    new OutputWriter({
      mode: 'human',
      stdout,
      stderr: new MemoryStream(),
    }).result('sync.pushed', result, { humanMessage: renderSyncApplied(result) })

    expect(stdout.value).toContain('node_modules')
    expect(stdout.value).toContain('npm ci')
    expect(renderSyncApplied(result)).toContain(
      'Left out: .next (cache), node_modules (dependencies)',
    )
    expect(renderSyncApplied(result)).toContain(
      'Dependencies are not uploaded; install them on the box.',
    )
    expect(renderSyncApplied(result)).toContain('Next: ocbox exec -- npm ci')
    expect(result.summary).toEqual({
      leftOut: [
        { path: '.next', reason: 'dependency-cache' },
        { path: 'node_modules', reason: 'dependency-cache' },
      ],
      installCommand: 'ocbox exec -- npm ci',
    })

    // Reporting the omission does not change what is uploaded.
    await expect(readFile(join(remote, 'node_modules', 'dep.js'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(readFile(join(remote, '.next', 'cache.js'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await readFile(join(remote, 'package-lock.json'), 'utf8')).toBe('{"lockfileVersion":3}')
    expect(await readFile(join(remote, 'app.js'), 'utf8')).toBe('app')
  })

  it('counts left-out .env files once and says how to provide them', async () => {
    const { context: sync, local, remote } = await pair()
    await writeFile(join(local, '.env'), 'TOKEN=x')
    await writeFile(join(local, '.env.local'), 'TOKEN=y')
    await writeFile(join(local, 'app.js'), 'app')

    const result = await runSyncApply(sync, 'push', applyOptions())

    expect(result.summary?.secretEnvironmentFiles).toBe(2)
    const rendered = renderSyncApplied(result)
    expect(rendered).toContain('Left out 2 .env files: secret files are never uploaded.')
    expect(rendered.match(/\.env files/g)).toHaveLength(1)
    await expect(readFile(join(remote, '.env'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('carries the push summary as JSON result fields', async () => {
    const { context: sync, local } = await pair()
    await mkdir(join(local, 'node_modules'))
    await writeFile(join(local, 'node_modules', 'dep.js'), 'dep')
    await writeFile(join(local, 'package-lock.json'), '{"lockfileVersion":3}')

    const result = await runSyncApply(sync, 'push', applyOptions())
    const stdout = new MemoryStream()
    new OutputWriter({ mode: 'json', stdout, stderr: new MemoryStream() }).result(
      'sync.pushed',
      result,
    )
    const envelope = JSON.parse(stdout.value) as {
      data: { summary: unknown }
    }

    expect(envelope.data.summary).toEqual({
      leftOut: [{ path: 'node_modules', reason: 'dependency-cache' }],
      installCommand: 'ocbox exec -- npm ci',
    })
  })

  it('names the excluded dependency folders on the source side of a pull', async () => {
    const { context: sync, local, remote } = await pair()
    await mkdir(join(remote, 'node_modules'))
    await writeFile(join(remote, 'node_modules', 'dep.js'), 'dep')
    await writeFile(join(remote, 'app.js'), 'app')

    const result = await runSyncApply(sync, 'pull', applyOptions())

    expect(renderSyncApplied(result)).toContain('Left out: node_modules (dependencies)')
    expect(renderSyncApplied(result)).not.toContain('install them on the box')
    expect(result.summary).toEqual({
      leftOut: [{ path: 'node_modules', reason: 'dependency-cache' }],
      installCommand: null,
    })
    await expect(readFile(join(local, 'node_modules', 'dep.js'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await readFile(join(local, 'app.js'), 'utf8')).toBe('app')
  })

  it.each([
    ['pnpm-lock.yaml', 'ocbox exec -- pnpm install --frozen-lockfile'],
    ['yarn.lock', 'ocbox exec -- yarn install --frozen-lockfile'],
  ])('names the install step for a pushed %s', async (lockfile, command) => {
    const { context: sync, local } = await pair()
    await writeFile(join(local, lockfile), 'lock')

    const result = await runSyncApply(sync, 'push', applyOptions())

    expect(result.summary?.installCommand).toBe(command)
    expect(renderSyncApplied(result)).toContain(`Next: ${command}`)
  })

  it('says dependencies must be installed on the box when no lockfile was pushed', async () => {
    const { context: sync, local } = await pair()
    await mkdir(join(local, 'node_modules'))
    await writeFile(join(local, 'node_modules', 'dep.js'), 'dep')
    await writeFile(join(local, 'app.js'), 'app')

    const result = await runSyncApply(sync, 'push', applyOptions())

    const rendered = renderSyncApplied(result)
    expect(rendered).toContain('Left out: node_modules (dependencies)')
    expect(rendered).toContain('Dependencies are not uploaded; install them on the box.')
    expect(rendered).not.toContain('Next:')
    expect(result.summary?.installCommand).toBeNull()
  })

  it('labels a package-manager store as cache instead of dependencies', async () => {
    const { context: sync, local } = await pair()
    await mkdir(join(local, '.yarn', 'cache'), { recursive: true })
    await writeFile(join(local, '.yarn', 'cache', 'pkg.zip'), 'cache')

    const result = await runSyncApply(sync, 'push', applyOptions())
    const rendered = renderSyncApplied(result)

    expect(rendered).toContain('.yarn (cache)')
    expect(rendered).not.toContain('install them on the box')
  })

  it('names every left-out dependency folder instead of truncating the list', async () => {
    const { context: sync, local } = await pair()
    // More than the plan view's 200-entry excluded cap: the summary must still
    // name every folder, not only the first 200.
    const folders = Array.from({ length: 205 }, (_, index) => `pkg${String(index)}/node_modules`)
    for (const folder of folders) {
      await mkdir(join(local, folder), { recursive: true })
      await writeFile(join(local, folder, 'dep.js'), 'dep')
    }

    const result = await runSyncApply(sync, 'push', applyOptions())
    const rendered = renderSyncApplied(result)

    expect(result.summary?.leftOut).toHaveLength(folders.length)
    for (const folder of folders) expect(rendered).toContain(`${folder} (dependencies)`)
    expect(rendered).not.toContain('more')
  })

  it('reports left-out folders and the install step for a hosted push', async () => {
    const directory = await root()
    const source = join(directory, 'source')
    await mkdir(source)
    await mkdir(join(source, 'node_modules'))
    await writeFile(join(source, 'node_modules', 'dep.js'), 'dep')
    await mkdir(join(source, '.next'))
    await writeFile(join(source, '.next', 'cache.js'), 'cache')
    await writeFile(join(source, 'package-lock.json'), '{"lockfileVersion":3}')
    await writeFile(join(source, 'app.js'), 'app')
    const receipt: CasResult = {
      version: 2,
      planId: `casdo_${'a'.repeat(30)}`,
      state: 'uploading',
      expiresAt: Date.now() + 100_000,
      replayed: false,
    }
    const context: SyncContext = {
      providerName: 'ocbox',
      projectId: ProjectIdSchema.parse('11111111-1111-4111-8111-111111111111'),
      sessionId: SessionIdSchema.parse('22222222-2222-4222-8222-222222222222'),
      localRoot: source,
      remoteRoot: join(directory, 'remote'),
      stateDirectory: join(directory, 'state'),
      casTransport: {
        scope: 'test',
        sessionId: 'sesdo_test',
        async call(request: Parameters<CasTransport['call']>[0]): Promise<CasResult> {
          return request.operation === 'plan' ? receipt : { ...receipt, state: 'succeeded' }
        },
      },
    }

    const result = await runSyncApply(context, 'push', applyOptions())
    const rendered = renderSyncApplied(result)

    expect(result.summary).toEqual({
      leftOut: [
        { path: '.next', reason: 'dependency-cache' },
        { path: 'node_modules', reason: 'dependency-cache' },
      ],
      installCommand: 'ocbox exec -- npm ci',
    })
    expect(rendered).toContain('Left out: .next (cache), node_modules (dependencies)')
    expect(rendered).toContain('Dependencies are not uploaded; install them on the box.')
    expect(rendered).toContain('Next: ocbox exec -- npm ci')
  })

  it('does not ask for an install when the pushed lockfile is unchanged', async () => {
    const { context: sync, local } = await pair()
    await writeFile(join(local, 'package-lock.json'), '{"lockfileVersion":3}')
    await runSyncApply(sync, 'push', applyOptions())

    await writeFile(join(local, 'app.js'), 'app')
    const result = await runSyncApply(sync, 'push', applyOptions())

    expect(result.summary?.installCommand).toBeNull()
    expect(renderSyncApplied(result)).not.toContain('Next:')
  })

  it('does not treat a root file named like an object method as a lockfile', async () => {
    const { context: sync, local } = await pair()
    await writeFile(join(local, 'constructor'), 'not a lockfile')

    const result = await runSyncApply(sync, 'push', applyOptions())

    expect(result.summary?.installCommand).toBeNull()
    expect(renderSyncApplied(result)).not.toContain('Next:')
  })

  it('round-trips binary content byte for byte', async () => {
    const { context: sync, local, remote } = await pair()
    const bytes = Uint8Array.of(0, 255, 1, 128, 10, 0, 42)
    await writeFile(join(local, 'blob.bin'), bytes)
    await runSyncApply(sync, 'push', applyOptions())
    expect(await readFile(join(remote, 'blob.bin'))).toEqual(Buffer.from(bytes))

    const next = Uint8Array.of(9, 8, 7, 0, 255)
    await writeFile(join(remote, 'blob.bin'), next)
    await runSyncApply(sync, 'pull', applyOptions())
    expect(hash(await readFile(join(local, 'blob.bin')))).toBe(hash(next))
  })

  it('fails closed on a symlink instead of dereferencing it', async () => {
    const { context: sync, local, remote } = await pair()
    const outside = await root()
    await writeFile(join(outside, 'secret.txt'), 'outside')
    await symlink(outside, join(local, 'link'), 'junction')
    const error = await runFailure(runSyncApply(sync, 'push', applyOptions()))
    expect(error.code).toBe('SYNC_CONFLICT')
    await expect(readFile(join(remote, 'secret.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('fails closed when the target root is not a directory', async () => {
    const local = await root()
    const parent = await root()
    const remote = join(parent, 'target-file')
    await writeFile(remote, 'occupied')
    const sync = await context(local, remote)
    await writeFile(join(local, 'value.txt'), 'v1')
    const error = await runFailure(runSyncApply(sync, 'push', applyOptions()))
    expect(error.code).toBe('SYNC_CONFLICT')
    expect(await readFile(remote, 'utf8')).toBe('occupied')
  })

  it('refuses a first pull into a non-empty local target', async () => {
    const { context: sync, local, remote } = await pair()
    await writeFile(join(remote, 'value.txt'), 'remote')
    await writeFile(join(local, 'preexisting.txt'), 'local')
    const error = await runFailure(runSyncApply(sync, 'pull', applyOptions()))
    expect(error.code).toBe('SYNC_CONFLICT')
  })

  it('fails closed for recovery-required state until recovery is explicit', async () => {
    const { context: sync, local, remote } = await pair()
    await writeFile(join(local, 'value.txt'), 'v1')
    await runSyncApply(sync, 'push', applyOptions())
    const state = join(dirname(remote), `.${basename(remote)}.ocbox-sync-state`)
    await writeFile(
      join(state, 'journal.json'),
      JSON.stringify({
        schemaVersion: 1,
        operationId: '00000000-0000-0000-0000-000000000000',
        stage: 'staged',
        hadTarget: null,
        stagingDirectory: 'stage-00000000-0000-0000-0000-000000000000',
        backupDirectory: 'backup-00000000-0000-0000-0000-000000000000',
      }),
    )
    const error = await runFailure(runSyncApply(sync, 'push', applyOptions()))
    expect(error.code).toBe('SYNC_FAILED')

    const recovered = await runSyncRecover(sync)
    expect(recovered.recovered).toBe(true)
    const after = await runSyncApply(sync, 'push', applyOptions())
    expect(after.applied).toBe(false)
  })

  it('fails closed on a corrupt stored baseline', async () => {
    const { context: sync, local } = await pair()
    await writeFile(join(local, 'value.txt'), 'v1')
    await runSyncApply(sync, 'push', applyOptions())
    const baselinePath = join(baselineDirectory(sync.stateDirectory, local), 'baseline.json')
    await writeFile(baselinePath, '{"schemaVersion":1,')
    const error = await runFailure(runSyncApply(sync, 'push', applyOptions()))
    expect(error.code).toBe('SYNC_INTEGRITY')
  })

  it('pulls explicitly included build outputs without exposing protected or unselected files', async () => {
    const { context: sync, local, remote } = await pair()
    await mkdir(join(remote, 'out', 'nested'), { recursive: true })
    await mkdir(join(remote, 'dist'))
    await mkdir(join(remote, 'node_modules', 'tool'), { recursive: true })
    await writeFile(join(remote, 'out', 'summary.json'), 'summary')
    await writeFile(join(remote, 'out', 'nested', 'regional.csv'), 'regional')
    await writeFile(join(remote, 'out', 'nested', 'ignored.csv'), 'ignored')
    await writeFile(join(remote, 'out', '.env'), 'OUTPUT_STATE=1')
    await writeFile(join(remote, 'dist', 'bundle.js'), 'bundle')
    await writeFile(join(remote, 'node_modules', 'tool', 'index.js'), 'dependency')
    await writeFile(join(remote, '.env'), 'LOCAL_STATE=1')

    const result = await runSyncApply(
      sync,
      'pull',
      applyOptions({
        cliRules: cliRules(
          [],
          [
            '/out/summary.json',
            '/out/nested/regional.csv',
            '/out/.env',
            '/.env',
            '/node_modules/tool/index.js',
          ],
        ),
      }),
    )

    expect(result.applied).toBe(true)
    expect(
      result.operations.filter((operation) => operation.kind === 'put-file').map((op) => op.path),
    ).toEqual(['out/nested/regional.csv', 'out/summary.json'])
    expect(await readFile(join(local, 'out', 'summary.json'), 'utf8')).toBe('summary')
    expect(await readFile(join(local, 'out', 'nested', 'regional.csv'), 'utf8')).toBe('regional')
    for (const path of [
      'out/nested/ignored.csv',
      'out/.env',
      '.env',
      'dist/bundle.js',
      'node_modules/tool/index.js',
    ]) {
      await expect(readFile(join(local, ...path.split('/')))).rejects.toMatchObject({
        code: 'ENOENT',
      })
    }
  })

  it('applies CLI include rules without weakening built-ins', async () => {
    const { context: sync, local, remote } = await pair()
    await writeFile(join(local, 'debug.log'), 'log')
    const rules = cliRules(['*.log'])
    await runSyncApply(sync, 'push', applyOptions({ cliRules: rules }))
    await expect(readFile(join(remote, 'debug.log'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('applies a deletion after interactive confirmation', async () => {
    const { context: sync, local, remote } = await pair()
    await writeFile(join(local, 'remove.txt'), 'remove')
    await runSyncApply(sync, 'push', applyOptions())
    await rm(join(local, 'remove.txt'))

    const applied = await runSyncApply(
      sync,
      'push',
      applyOptions({ delete: true, interactive: true, confirm: async () => true }),
    )
    expect(applied.applied).toBe(true)
    await expect(readFile(join(remote, 'remove.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reconciles a pending baseline left after the target commit', async () => {
    const { context: sync, local } = await pair()
    const baselinePath = join(baselineDirectory(sync.stateDirectory, local), 'baseline.json')
    const pendingPath = join(baselineDirectory(sync.stateDirectory, local), 'pending-baseline.json')

    await writeFile(join(local, 'value.txt'), 'v1')
    await runSyncApply(sync, 'push', applyOptions())
    const first = JSON.parse(await readFile(baselinePath, 'utf8')) as Record<string, unknown>

    await writeFile(join(local, 'value.txt'), 'v2')
    await runSyncApply(sync, 'push', applyOptions())
    const second = JSON.parse(await readFile(baselinePath, 'utf8')) as Record<string, unknown>

    // Simulate a crash between the target commit and baseline promotion: the
    // target already holds v2, but only the stale v1 baseline is persisted.
    await writeFile(baselinePath, JSON.stringify(first))
    await writeFile(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        operationId: '55555555-5555-4555-8555-555555555555',
        mode: 'push',
        targetSide: 'remote',
        baseline: second,
      }),
    )

    const retry = await runSyncApply(sync, 'push', applyOptions())
    expect(retry.applied).toBe(false)
    expect(JSON.parse(await readFile(baselinePath, 'utf8'))).toEqual(second)
    await expect(readFile(pendingPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('discards a pending baseline whose target never reached the desired state', async () => {
    const { context: sync, local } = await pair()
    const baselinePath = join(baselineDirectory(sync.stateDirectory, local), 'baseline.json')
    const pendingPath = join(baselineDirectory(sync.stateDirectory, local), 'pending-baseline.json')
    await writeFile(join(local, 'value.txt'), 'v1')
    await runSyncApply(sync, 'push', applyOptions())
    const first = JSON.parse(await readFile(baselinePath, 'utf8')) as Record<string, unknown>

    await writeFile(join(local, 'value.txt'), 'v2')
    const desired = createVerifiedBaseline(
      await scanSourceManifest(local),
      UtcTimestampSchema.parse('2026-09-10T00:00:00.000Z'),
    )
    await writeFile(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        operationId: '66666666-6666-4666-8666-666666666666',
        mode: 'push',
        targetSide: 'remote',
        baseline: desired,
      }),
    )

    const recovered = await runSyncRecover(sync)
    expect(recovered.recovered).toBe(true)
    expect(JSON.parse(await readFile(baselinePath, 'utf8'))).toEqual(first)
    await expect(readFile(pendingPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('fails closed on diff while a pending baseline is unreconciled', async () => {
    const { context: sync, local } = await pair()
    const baselinePath = join(baselineDirectory(sync.stateDirectory, local), 'baseline.json')
    const pendingPath = join(baselineDirectory(sync.stateDirectory, local), 'pending-baseline.json')
    await writeFile(join(local, 'value.txt'), 'v1')
    await runSyncApply(sync, 'push', applyOptions())
    await writeFile(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        operationId: '77777777-7777-4777-8777-777777777777',
        mode: 'push',
        targetSide: 'remote',
        baseline: JSON.parse(await readFile(baselinePath, 'utf8')),
      }),
    )
    const error = await runFailure(runSyncDiff(sync, { cliRules: [] }))
    expect(error.code).toBe('SYNC_FAILED')
  })

  it('fails closed when a concurrent sync holds the Session lock', async () => {
    const { context: sync, local } = await pair()
    await writeFile(join(local, 'value.txt'), 'v1')
    const lock = new ExclusiveFileLock({
      timeoutMilliseconds: 0,
      createTimeoutError: () => new Error('sync-test-lock-timeout'),
      createCancelledError: () => new Error('sync-test-lock-cancelled'),
    })
    const path = join(sync.stateDirectory, 'sync', PROJECT_ID, SESSION_ID, 'sync.lock')
    await lock.withLock(path, undefined, async () => {
      const error = await runFailure(
        runSyncApply(sync, 'push', applyOptions({ lockTimeoutMilliseconds: 0 })),
      )
      expect(error.code).toBe('OPERATION_CONFLICT')
    })
  })
})

function applyView(overrides: Partial<SyncApplyView> = {}): SyncApplyView {
  return {
    schemaVersion: 1,
    mode: 'push',
    sessionId: SESSION_ID,
    firstSync: false,
    additions: [],
    modifications: [],
    deletions: [],
    renames: [],
    conflicts: [],
    operations: [],
    requiresDeletionApproval: false,
    blocked: [],
    collisions: [],
    excluded: [],
    applied: true,
    baselineUpdated: false,
    operationId: 'casdo_000000000000000000000000000000',
    protocolVersion: 2,
    uploadedBlobs: 0,
    uploadedBytes: 0,
    ...overrides,
  }
}

function change(path: string) {
  return { side: 'local', kind: 'file', path }
}

describe('renderSyncApplied (protocol v2)', () => {
  it('reports file counts and the changed paths, not only blobs', () => {
    const rendered = renderSyncApplied(
      applyView({
        additions: [change('package.json'), change('test.mjs')],
        modifications: [change('src.txt')],
        deletions: [change('old.txt')],
        uploadedBlobs: 2,
        uploadedBytes: 681,
      }),
    )

    expect(rendered).toBe(
      [
        'Source synced: 2 addition(s), 1 modification(s), 1 deletion(s); 3 file(s) changed, 681 bytes; uploaded 2 blob(s), 681 bytes.',
        'package.json',
        'test.mjs',
        'src.txt',
        'old.txt',
      ].join('\n'),
    )
  })

  it('bounds the changed paths to ten and says how many more there are', () => {
    const additions = Array.from({ length: 11 }, (_, index) => change(`add-${index}.txt`))
    const rendered = renderSyncApplied(
      applyView({
        additions,
        modifications: [change('modified.txt')],
        deletions: [change('deleted.txt')],
      }),
    )
    const lines = rendered.split('\n')

    expect(lines[0]).toBe(
      'Source synced: 11 addition(s), 1 modification(s), 1 deletion(s); 12 file(s) changed, 0 bytes; uploaded 0 blob(s), 0 bytes. (content already on the box)',
    )
    expect(lines.slice(1, 11)).toEqual(additions.slice(0, 10).map((entry) => entry.path))
    expect(lines[11]).toBe('… and 3 more')
    expect(lines).toHaveLength(12)
  })

  it('says the source is unchanged when no file changed', () => {
    expect(renderSyncApplied(applyView())).toBe('Source unchanged.')
  })

  it('renders pulled paths as text instead of printing an object', () => {
    const rendered = renderSyncApplied(
      applyView({
        mode: 'pull',
        additions: [change('src/added.js')],
        modifications: [change('src/calc.js')],
        pulledFiles: ['src/added.js', 'src/calc.js'],
        pulledBytes: 77,
        deletedFiles: [],
      }),
    )

    expect(rendered).toBe(
      [
        'Source pulled: 1 addition(s), 1 modification(s); wrote 2 file(s), 77 bytes, removed 0 path(s).',
        'src/added.js',
        'src/calc.js',
      ].join('\n'),
    )
    expect(rendered).not.toContain('[object Object]')
  })

  it('ends the diff list with one legend line', () => {
    const rendered = renderSyncPlan(
      applyView({
        mode: 'diff',
        additions: [change('added.txt')],
        modifications: [change('modified.txt')],
        deletions: [change('deleted.txt')],
      }),
    )

    expect(rendered.split('\n').at(-1)).toBe('+ added  ~ modified  - deleted (remote = in the box)')
  })
})
