import { describe, expect, it } from 'vitest'
import { withRefusalEnvelope } from '../../src/api/client/errors.js'
import { newRequestId } from '../../src/auth/errors.js'
import { OcboxError, RedactedDetailsSchema } from '../../src/errors/index.js'
import { ClaudeSettingsPathBoundaryError } from '../../src/agents/claude-code/path-boundary.js'
import { OutputWriter } from '../../src/output/index.js'
import { findSensitiveMaterial, redactForOutput } from '../../src/security/index.js'
import { isServerRoutePath, isServerRouteToken } from '../../src/security/route-path.js'

const REQUEST_ID = '11111111-1111-4111-8111-111111111111'

/**
 * The next steps the hosted service writes (apps/api/src/productFailures.ts,
 * sessionPublicProjection.ts, adapters/apiMetadata.ts and mcp.ts on the
 * product's codex/product-delivery branch). Each names a web-app page or an
 * API route; none says anything about the caller's machine, so all must reach
 * the user intact. A slash token outside those shapes stays host-local.
 */
const SERVER_NEXT_STEPS = [
  'List the box sizes your plan offers (GET /v1/sizes), then create the box with one of them.',
  'Open the billing portal (POST /v1/billing/portal) to change or cancel it.',
  'Start a checkout (POST /v1/billing/checkout); the portal opens after the first payment.',
  'List the project environments (GET /v1/projects/{projectId}/environments) and create one (POST) when needed.',
  'List the sizes your plan allows (GET /v1/sizes), then create the box with one of them (or omit requestedSpec).',
  'Retry the delete (DELETE /v1/projects/{projectId} or project_delete); if another delete is still running, wait for it to answer.',
  "Get the account's billing: plan, how it is paid (none, credit or exempt), credit in micro-USD, box-hours used this month and the plan's cap, and boxes at once. The same body as GET /v1/billing. Next: with plan none or no credit left, buy credit or start Starter in the web app's billing page.",
  'Open /app/billing in the OpenCloudBox web app to buy credit or subscribe.',
  'Add credit at /app/billing in the OpenCloudBox web app.',
  'Add credit at /app/billing and switch to pay as you go, or wait for next month.',
] as const

/** Tokens that must stay host-local, with the substring that must not survive. */
const HOST_LOCAL_PATHS = [
  { value: '/home/x', leaked: '/home/x' },
  { value: 'See /Users/x for the project.', leaked: '/Users/x' },
  { value: 'The file is at /tmp/x.', leaked: '/tmp/x' },
  { value: '/var/folders/ab/cd/T/x', leaked: '/var/folders' },
  { value: 'Read /workspace/.env before retrying.', leaked: '/workspace' },
  { value: 'C:\\Users\\x\\project', leaked: 'Users' },
  { value: '\\\\host\\share\\file', leaked: 'host' },
  // Regressions restored from main's base rule.
  { value: '\\\\MY FILESERVER\\project\\secret.txt', leaked: 'FILESERVER' },
  { value: '\\\\server\\', leaked: 'server' },
  { value: 'C:\\', leaked: 'C:' },
  { value: 'aC:\\Users\\Ada\\file.txt', leaked: 'Users' },
  { value: '/', leaked: '/' },
  // A backticked path must be classified the same by output and the schema.
  { value: '`/home/ada/x`', leaked: '/home/ada' },
  // Route-shaped host paths the old prefix allow-list let through.
  { value: '/app/elsewhere', leaked: '/app/elsewhere' },
  { value: '/app/home/ada/.ssh/id_rsa', leaked: '/app/home' },
  { value: '/v1/home/alice/x', leaked: '/v1/home' },
] as const

describe('server routes and host-local paths', () => {
  it.each(SERVER_NEXT_STEPS)('passes a hosted next step through intact: %s', (step) => {
    expect(redactForOutput(step)).toBe(step)
    expect(findSensitiveMaterial(step)).toEqual([])
    expect(RedactedDetailsSchema.safeParse({ nextStep: step }).success).toBe(true)
    expect(
      () =>
        new OcboxError({
          code: 'INVALID_SPEC',
          message: step,
          requestId: newRequestId(),
        }),
    ).not.toThrow()
  })

  it('carries a route-naming refusal next step into the human message unchanged', () => {
    const base = new OcboxError({
      code: 'INVALID_SPEC',
      message: 'This box size is not available on your plan',
      requestId: REQUEST_ID as never,
    })
    const step =
      'List the box sizes your plan offers (GET /v1/sizes), then create the box with one of them.'
    const mapped = withRefusalEnvelope(base, {
      reasonCode: 'size_not_in_plan',
      nextStep: step,
      limitName: 'sizes',
      limitValue: 1,
    })

    // biome-ignore lint/complexity/useLiteralKeys: TS4111 needs the indexed form for a record
    expect(mapped.details?.['nextStep']).toBe(step)
    expect(mapped.message).toBe(
      `This box size is not available on your plan. The sizes limit is 1. Next: ${step}`,
    )
  })

  it('drops a refusal next step that carries a host-local path', () => {
    const base = new OcboxError({
      code: 'INVALID_SPEC',
      message: 'This box size is not available on your plan',
      requestId: REQUEST_ID as never,
    })
    const mapped = withRefusalEnvelope(base, {
      reasonCode: 'size_not_in_plan',
      nextStep: 'Upload /home/ada/.ssh/id_ed25519 and retry.',
    })

    // biome-ignore lint/complexity/useLiteralKeys: TS4111 needs the indexed form for a record
    expect(mapped.details?.['nextStep']).toBeUndefined()
    expect(mapped.message).not.toContain('/home/ada')
  })

  it.each(HOST_LOCAL_PATHS)('still redacts a host-local path: $value', ({ value, leaked }) => {
    const redacted = redactForOutput(value)
    expect(redacted).toContain('[LOCAL_PATH]')
    expect(redacted).not.toContain(leaked)
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it.each([
    '/v1/../../etc/passwd',
    '/app/../../etc/passwd',
    '/v1/..',
    '/v1/sizes?plan=pro',
    '/v1/sizes#top',
    '/v1/sizes/x.js',
    '/app/projects/a%2Fb',
    '/app/billing.json',
    '/v1/./sizes',
    '/v1/sizes\\..\\etc',
    '/app/billing..',
    '/app/elsewhere',
  ])('keeps a route-shaped trick redacted: %s', (value) => {
    expect(redactForOutput(value)).toBe('[LOCAL_PATH]')
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
  })

  it.each([
    '/v1/sizes',
    '/v1/sizes.',
    '/v1/sizes)',
    '/v1/sizes).',
    '/v1/billing',
    '/v1/billing.',
    '/v1/billing/portal',
    '/v1/billing/checkout',
    '/v1/projects/{projectId}',
    '/v1/projects/{projectId}/environments',
    '/v1/projects/01ARZ3NDEKTSV4RRFFQ69G5FAV/environments',
    '/v1/operations/{operationId}',
    '/app/billing',
    '/app/projects',
    '/app/sessions',
    '/app/environments',
  ])('classifies a server route path: %s', (value) => {
    expect(isServerRoutePath(value)).toBe(true)
  })

  it.each([
    '/home/x',
    '/Users/x',
    '/v1',
    '/v1/',
    '/v1//x',
    '/apps/x',
    '/app',
    '/app/x',
    '/app/elsewhere',
    '/app/home/ada/.ssh/id_rsa',
    '/v1/home/alice/x',
    '/v1/operations/x.y',
    '/v1/operations/x/y',
    '/v1/sizes?plan=pro',
    '/v1/sizes#top',
    '/v1/../x',
    '/v1/./sizes',
    '/app/billing.json',
    '/app/billing..',
    '/APP/billing',
    '/V1/sizes',
    '/v1/SIZES',
  ])('classifies anything else as host-local: %s', (value) => {
    expect(isServerRoutePath(value)).toBe(false)
  })

  it('classifies a backticked route token written verbatim in prose', () => {
    expect(isServerRouteToken(' `/app/billing`')).toBe(true)
    expect(redactForOutput('Open `/app/billing` in the web app.')).toBe(
      'Open `/app/billing` in the web app.',
    )
    expect(RedactedDetailsSchema.safeParse({ nextStep: 'Use `/v1/sizes`.' }).success).toBe(true)
  })

  it('classifies a backticked host path the same at both redaction sites', () => {
    const value = 'Check `/home/ada/x` before retrying.'
    // The rule consumes the opening backtick with the token, exactly as main did.
    expect(redactForOutput(value)).toBe('Check [LOCAL_PATH] before retrying.')
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })
})

/**
 * The reviewer's end-to-end case: `agent doctor claude-code` on a settings file
 * that is a symlink to a real file under a temp directory printed the resolved
 * host path. The planner's boundary message names the *resolved* target, so the
 * schema and output must both treat any of those as host-local, including a
 * resolved path that happens to start with `/app`.
 */
describe('agent doctor symlink refusal paths', () => {
  it('never keeps a resolved host path whose shape starts like a web page', async () => {
    const { mkdir, mkdtemp, realpath, rm, symlink, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { liveFileAccess, planDoctor } = await import('../../src/agents/claude-code/planner.js')
    const { resolveClaudeSettingsLayout } = await import(
      '../../src/agents/claude-code/settings-sources.js'
    )

    const root = await mkdtemp(join(tmpdir(), 'ocbox-k13-doctor-'))
    try {
      // A project whose real directory is `<root>/app/elsewhere`, reached
      // through a symlinked `.claude` escaping the project root.
      const project = join(root, 'proj')
      const elsewhere = join(root, 'app', 'elsewhere')
      await mkdir(project, { recursive: true })
      await mkdir(elsewhere, { recursive: true })
      await writeFile(join(elsewhere, 'secret.json'), '{}', 'utf8')
      await symlink(elsewhere, join(project, '.claude'), 'junction')

      const layout = resolveClaudeSettingsLayout({
        homeDirectory: join(root, 'home'),
        projectDirectory: project,
        platformOverride: process.platform,
        managedPathOverride: null,
      })
      const error = await planDoctor({
        layout,
        scope: 'project',
        sessionId: null,
        claudeVersionRaw: '2.0.51 (Claude Code)',
        files: liveFileAccess(),
      }).then(
        () => null,
        (failure: unknown) => failure,
      )
      expect(error).not.toBeNull()
      const message = error instanceof Error ? error.message : String(error)
      // Windows runners hand out a short-name temp path (RUNNER~1); the
      // refusal names the resolved long path, so compare against that.
      const resolved = await realpath(elsewhere)
      expect(message).toContain(resolved)

      // Both redaction sites must hide the resolved host path.
      expect(redactForOutput(message)).not.toContain(resolved)
      expect(findSensitiveMaterial(message)).toEqual([{ kind: 'local-path', path: [] }])
      expect(RedactedDetailsSchema.safeParse({ message }).success).toBe(false)

      // The same refusal with a resolved target whose first segment is `app`,
      // as the reviewer saw it printed. The message shape matches the one this
      // test just produced; only the resolved path differs, and `/app` is never
      // created on disk.
      const refusal = `Refusing to operate on "${join(project, '.claude', 'settings.json')}": it resolves to "/app/elsewhere", outside the expected root "${join(project, '.claude')}". A ".claude" directory or settings file that is a symlink, junction, or reparse point escaping the project/user settings root is not followed.`
      const stream = () => {
        const sink = {
          value: '',
          isTTY: false,
          write: (chunk: string) => {
            sink.value += chunk
          },
        }
        return sink
      }
      const stderr = stream()
      new OutputWriter({ mode: 'human', stdout: stream(), stderr }).error(
        new ClaudeSettingsPathBoundaryError(refusal),
      )
      expect(stderr.value).not.toContain('/app/elsewhere')
      expect(stderr.value).toContain('[LOCAL_PATH]')
      expect(findSensitiveMaterial(refusal)).toEqual([{ kind: 'local-path', path: [] }])
      expect(RedactedDetailsSchema.safeParse({ message: refusal }).success).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
