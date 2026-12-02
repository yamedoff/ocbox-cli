import { describe, expect, it } from 'vitest'
import { withRefusalEnvelope } from '../../src/api/client/errors.js'
import { newRequestId } from '../../src/auth/errors.js'
import { OcboxError, RedactedDetailsSchema } from '../../src/errors/index.js'
import { findSensitiveMaterial, redactForOutput } from '../../src/security/index.js'
import { isServerRoutePath } from '../../src/security/route-path.js'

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

const HOST_LOCAL_PATHS = [
  '/home/x',
  'See /Users/x for the project.',
  'The file is at /tmp/x.',
  '/var/folders/ab/cd/T/x',
  'Read /workspace/.env before retrying.',
  'C:\\Users\\x\\project',
  '\\\\host\\share\\file',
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

  it.each(HOST_LOCAL_PATHS)('still redacts a host-local path: %s', (value) => {
    expect(redactForOutput(value)).toContain('[LOCAL_PATH]')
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
  ])('keeps a route-shaped trick redacted: %s', (value) => {
    expect(redactForOutput(value)).toBe('[LOCAL_PATH]')
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
  })

  it('keeps the separator it consumed when redacting a path mid-sentence', () => {
    expect(redactForOutput('Opened /home/x today')).toBe('Opened [LOCAL_PATH] today')
    expect(redactForOutput('See https://preview.example.test/workspace')).toBe(
      'See https://preview.example.test/workspace',
    )
  })

  it.each([
    '/v1',
    '/v1/sizes',
    '/v1/projects/{projectId}/environments',
    '/app',
    '/app/billing',
    '/app/projects',
    '/v1/operations/abc',
  ])('classifies a server route path: %s', (value) => {
    expect(isServerRoutePath(value)).toBe(true)
  })

  it.each(['/home/x', '/Users/x', '/v1/../x', '/v1/x?y', '/v1/', '/v1//x', '/apps/x'])(
    'classifies anything else as host-local: %s',
    (value) => {
      expect(isServerRoutePath(value)).toBe(false)
    },
  )
})
