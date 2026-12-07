import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SandboxSpec } from '../../src/domain/spec.js'
import { hostedSpecification } from '../../src/providers/ocbox/hosted-specification.js'
import { HostedSessionSchema } from '../../src/providers/ocbox/wire.js'
import { testSpec } from './doubles.js'

describe('pinned hosted contract', () => {
  it('pins the reviewed OpenAPI artifact without drift', () => {
    const root = process.cwd()
    const artifact = readFileSync(join(root, 'openapi', 'openapi.yaml'))
    const provenance = JSON.parse(
      readFileSync(join(root, 'openapi', 'PROVENANCE.json'), 'utf8'),
    ) as {
      bytes: number
      sha256: string
      sourceCommit: string
    }
    expect(provenance.sourceCommit).toMatch(/^[0-9a-f]{40}$/)
    expect(provenance.sha256).toBe(createHash('sha256').update(artifact).digest('hex'))
    expect(provenance.bytes).toBe(artifact.length)
    // The generated client carries the same pin in its header comment.
    const source = readFileSync(join(root, 'src', 'api', 'generated', 'client.ts'), 'utf8')
    expect(source).toContain(`Pinned source commit: ${provenance.sourceCommit}`)
    expect(source).toContain(`Pinned source SHA-256: ${provenance.sha256}`)
  })

  it('exposes the T14 operation surface used by the hosted provider', async () => {
    const client = await import('../../src/api/generated/client.js')
    expect(typeof client.createClient).toBe('function')
    const source = readFileSync(join(process.cwd(), 'src', 'api', 'generated', 'client.ts'), 'utf8')
    for (const operation of [
      'createSession',
      'getSession',
      'startSession',
      'stopSession',
      'getOperation',
      'cancelOperation',
      'createExecution',
      'listExecutionEvents',
      'getExecutionResult',
      'createSourceManifest',
      'uploadSourceChunk',
      'verifySourceChecksum',
      'listSnapshots',
      'getMeta',
    ]) {
      expect(source).toContain(operation)
    }
    // Retired operations the hosted service no longer publishes must stay gone
    // from the generated surface the provider calls.
    for (const operation of ['createPreview', 'deletePreview', 'pauseSession']) {
      expect(source).not.toContain(`async ${operation}(`)
    }
  })

  it('publishes the current 66-operation surface, including the auth/session reads', async () => {
    const client = await import('../../src/api/generated/client.js')
    const source = readFileSync(join(process.cwd(), 'src', 'api', 'generated', 'client.ts'), 'utf8')
    // The vendored artifact is the canonical public contract: 66 operations.
    // The six auth/session operations the beta-free batch added are published
    // and generated, so the surface count and the new methods are pinned here.
    const surface = JSON.parse(
      readFileSync(join(process.cwd(), 'openapi', 'SURFACE.json'), 'utf8'),
    ) as { operations: { operationId: string }[] }
    expect(surface.operations).toHaveLength(66)
    for (const operation of [
      'readAuthSession',
      'readAuthSessionByPost',
      'listAuthSessions',
      'listLinkedAccounts',
      'revokeAllSessions',
      'revokeOtherSessions',
    ]) {
      expect(surface.operations.map((entry) => entry.operationId)).toContain(operation)
      expect(source).toContain(`async ${operation}(`)
    }
    expect(typeof client.createClient).toBe('function')
  })

  it('parses the measured refused session the hosted API sends', () => {
    const parsed = HostedSessionSchema.safeParse({
      createdAt: '2026-10-29T00:00:00.000Z',
      effectiveSpec: { cpu: 1, memory: 1024, region: 'us', runtime: 'python' },
      id: 'ses_9d6b3eb74aae3741801b93a37e4ff2',
      normalizedState: 'failed',
      primarySandboxId: null,
      projectId: 'project-alice',
      rawState: 'admission_denied',
      requestedSpec: {},
      sandboxes: [],
      updatedAt: '2026-10-29T00:00:00.000Z',
      failure: {
        reasonCode: 'user_active_limit',
        nextStep:
          'You have reached the number of running boxes for your plan; stop or destroy one (session_list) and retry.',
      },
    })
    expect(parsed.success).toBe(true)
    expect(parsed.success ? parsed.data.normalizedState : null).toBe('failed')
    expect(parsed.success ? parsed.data.failure?.reasonCode : null).toBe('user_active_limit')
  })

  it('maps the hosted public scalar effective fields onto the full specification', () => {
    const requested = testSpec() as SandboxSpec
    const result = hostedSpecification(
      requested,
      { cpu: 2, memory: 4096, region: 'eu-west', runtime: 'managed', lifetimeSeconds: 1800 },
      '2026-09-12T10:02:00.000Z',
      { lifetimeSeconds: 1800 },
      { lifetimeSeconds: 1800 },
    )
    const effective = result.effective
    expect(effective).not.toBeNull()
    expect(effective?.cpu.millicores).toBe(2000)
    expect(effective?.memory.bytes).toBe(4096 * 2 ** 20)
    expect(effective?.region).toBe('eu-west')
    expect(effective?.image).toEqual(testSpec()['image'])
    expect(effective?.lifecycle.maximumRuntimeMilliseconds).toBe(1_800_000)
    expect(effective?.lifecycle.autoDestroyAfterMilliseconds).toBeNull()
    expect(result.requested.lifecycle.maximumRuntimeMilliseconds).toBe(1_800_000)
    expect(result.effectiveObservedAt).toBe('2026-09-12T10:02:00.000Z')
  })
})
