import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { createOcboxApiClient, type OcboxApiClient } from '../api/client/index.js'
import type { ApiResult } from '../api/generated/client.js'
import { newRequestId } from '../auth/errors.js'
import {
  type AuthCommandFlags,
  createCredentialStore,
  createHostedTokenManager,
  resolveAuthEndpoints,
  resolveAuthStateDirectory,
} from '../auth/runtime.js'
import { IdempotencyKeySchema, RequestIdSchema } from '../domain/ids.js'
import { OcboxError } from '../errors/index.js'
import { SafeErrorSchema } from '../hosted/safe-error.js'

// These schemas mirror the pinned public OpenAPI DTOs. Unknown/private fields
// fail closed before they can enter CLI JSON or human output.
const id = z.string().min(1)
const name = z.string().min(1).max(200)
const timestamp = z.iso.datetime({ offset: true })
export const ProjectSchema = z.strictObject({
  id,
  name,
  createdAt: timestamp,
  updatedAt: timestamp,
})
export const EnvironmentSchema = z.strictObject({
  id,
  name,
  createdAt: timestamp,
  updatedAt: timestamp,
  projectId: id,
  selected: z.boolean(),
})
export const ProjectPageSchema = z.strictObject({
  data: z.array(ProjectSchema),
  nextCursor: z.string().nullable(),
})
export const EnvironmentPageSchema = z.strictObject({
  data: z.array(EnvironmentSchema),
  nextCursor: z.string().nullable(),
})
const ResourceLinkSchema = z.strictObject({
  type: z.enum(['project', 'environment', 'session', 'execution', 'sourceManifest', 'preview']),
  id,
})
/** Asynchronous operation returned by destructive project/environment deletes. */
export const HostedOperationSchema = z.strictObject({
  id,
  createdAt: timestamp,
  updatedAt: timestamp,
  kind: z.string().min(1).max(64),
  projectId: id.nullable(),
  sessionId: id.nullable(),
  state: z.enum(['pending', 'running', 'succeeded', 'cancelled', 'failed']),
  progress: z.number().int().min(0).max(100),
  requestId: z.string().min(1).max(128),
  error: SafeErrorSchema.nullable(),
  resource: ResourceLinkSchema.nullable(),
})
const querySchema = z.strictObject({
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(100).optional(),
})
/** `order` is the MCP listing direction; only the projects route publishes it. */
const orderedQuerySchema = querySchema.extend({
  order: z.enum(['newest', 'oldest']).optional(),
})
const namedSchema = z.strictObject({ name })
const updateEnvironmentSchema = z
  .strictObject({ name: name.optional(), selected: z.boolean().optional() })
  .refine((body) => body.name !== undefined || body.selected !== undefined)

export type MetadataAction =
  | 'project.list'
  | 'project.create'
  | 'project.get'
  | 'project.update'
  | 'project.delete'
  | 'environment.list'
  | 'environment.create'
  | 'environment.get'
  | 'environment.update'
export interface MetadataInput {
  readonly projectId?: string | undefined
  readonly environmentId?: string | undefined
  readonly name?: string | undefined
  readonly selected?: boolean | undefined
  readonly cursor?: string | undefined
  readonly limit?: number | undefined
  readonly order?: 'newest' | 'oldest' | undefined
  readonly confirmInUse?: boolean | undefined
  readonly idempotencyKey?: string | undefined
}

function invalid(message: string): OcboxError {
  return new OcboxError({ code: 'CONFIG_INVALID', message, requestId: newRequestId() })
}

/** Validate without including rejected values or response bodies in diagnostics. */
function inputOf<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw invalid(`Invalid ${label}; consult command help for accepted values`)
  return parsed.data
}

/** Issuer-bound metadata access does not depend on a selected hosted project. */
export function createMetadataClient(
  flags: AuthCommandFlags,
  environment: NodeJS.ProcessEnv = process.env,
): OcboxApiClient {
  const protocol = resolveAuthEndpoints(flags, environment)
  const tokens = createHostedTokenManager({
    credentialStore: createCredentialStore(environment),
    endpoints: protocol,
    stateDirectory: resolveAuthStateDirectory({ flags, environment }),
  })
  return createOcboxApiClient({ protocol, tokens })
}

/**
 * Run one bounded metadata request. Pagination is deliberately caller-driven;
 * a supplied mutation key makes retry/replay safe across CLI invocations.
 */
export async function runMetadataAction(
  api: OcboxApiClient,
  action: MetadataAction,
  input: MetadataInput,
  signal?: AbortSignal,
) {
  try {
    return await dispatchMetadataAction(api, action, input, signal)
  } catch (error) {
    if (error instanceof OcboxError) throw error
    // JSON.parse errors can embed raw response bytes. Unexpected transport or
    // parsing errors must never carry their message/cause across the boundary.
    throw new OcboxError({
      code: signal?.aborted === true ? 'OPERATION_CANCELLED' : 'INTERNAL',
      message:
        signal?.aborted === true
          ? 'Hosted metadata request cancelled'
          : 'Hosted metadata request failed',
      requestId: newRequestId(),
    })
  }
}

async function dispatchMetadataAction(
  api: OcboxApiClient,
  action: MetadataAction,
  input: MetadataInput,
  signal?: AbortSignal,
) {
  const key = () =>
    inputOf(IdempotencyKeySchema, input.idempotencyKey ?? randomUUID(), 'idempotency key')
  const projectId = () => inputOf(id, input.projectId, 'project ID')
  const environmentId = () => inputOf(id, input.environmentId, 'environment ID')
  const named = () => inputOf(namedSchema, { name: input.name }, 'name (1–200 characters)')
  const query = () => {
    const parsed = inputOf(
      querySchema,
      {
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      },
      'pagination (limit 1–100)',
    )
    return {
      ...(parsed.cursor === undefined ? {} : { cursor: parsed.cursor }),
      ...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
    }
  }
  const orderedQuery = () => {
    const parsed = inputOf(
      orderedQuerySchema,
      {
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.order === undefined ? {} : { order: input.order }),
      },
      'pagination (limit 1–100, order newest or oldest)',
    )
    return {
      ...(parsed.cursor === undefined ? {} : { cursor: parsed.cursor }),
      ...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
      ...(parsed.order === undefined ? {} : { order: parsed.order }),
    }
  }
  const options = signal === undefined ? {} : { signal }
  let response: ApiResult<unknown>
  let schema: z.ZodType = action.startsWith('project.') ? ProjectSchema : EnvironmentSchema
  switch (action) {
    case 'project.list':
      schema = ProjectPageSchema
      response = await api.generated.listProjects({ query: orderedQuery(), ...options })
      break
    case 'project.create':
      response = await api.generated.createProject({
        body: named(),
        idempotencyKey: key(),
        ...options,
      })
      break
    case 'project.get':
      response = await api.generated.getProject({ path: { projectId: projectId() }, ...options })
      break
    case 'project.update':
      response = await api.generated.updateProject({
        path: { projectId: projectId() },
        body: named(),
        idempotencyKey: key(),
        ...options,
      })
      break
    case 'project.delete':
      schema = HostedOperationSchema
      response = await api.generated.deleteProject({
        path: { projectId: projectId() },
        // MCP `project_delete` takes `confirmInUse`; the REST route accepts it only
        // for compatibility and refuses a live box either way.
        ...(input.confirmInUse === undefined ? {} : { body: { confirmInUse: input.confirmInUse } }),
        idempotencyKey: key(),
        ...options,
      })
      break
    case 'environment.list':
      schema = EnvironmentPageSchema
      response = await api.generated.listEnvironments({
        path: { projectId: projectId() },
        query: query(),
        ...options,
      })
      break
    case 'environment.create':
      response = await api.generated.createEnvironment({
        path: { projectId: projectId() },
        body: named(),
        idempotencyKey: key(),
        ...options,
      })
      break
    case 'environment.get':
      response = await api.generated.getEnvironment({
        path: { environmentId: environmentId() },
        ...options,
      })
      break
    case 'environment.update': {
      const body = inputOf(
        updateEnvironmentSchema,
        {
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.selected === undefined ? {} : { selected: input.selected }),
        },
        'environment update (provide --name or --selected)',
      )
      response = await api.generated.updateEnvironment({
        path: { environmentId: environmentId() },
        body: {
          ...(body.name === undefined ? {} : { name: body.name }),
          ...(body.selected === undefined ? {} : { selected: body.selected }),
        },
        idempotencyKey: key(),
        ...options,
      })
      break
    }
  }
  const expectedStatus = action.endsWith('.create')
    ? [201]
    : action === 'project.delete'
      ? [202]
      : [200]
  const { body, meta } = api.assertSuccess(action, response, expectedStatus)
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    throw new OcboxError({
      code: 'INTERNAL',
      message: 'Hosted metadata response does not match the public contract',
      requestId: RequestIdSchema.safeParse(meta.requestId).data ?? newRequestId(),
    })
  }
  return { resource: parsed.data, meta }
}
