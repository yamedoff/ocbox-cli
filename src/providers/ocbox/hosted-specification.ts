import type { CreateSessionRequest } from '../../api/generated/client.js'
import type { ProjectId } from '../../domain/ids.js'
import { SandboxIdSchema, SessionIdSchema } from '../../domain/ids.js'
import type { RequestedEffectiveSpec, SandboxSpec } from '../../domain/spec.js'
import { SandboxSpecSchema } from '../../domain/spec.js'
import { UtcTimestampSchema } from '../../domain/timestamps.js'
import type { HostedCreateBody, HostedSandboxMapping } from '../../lifecycle/schema.js'
import type { ProviderCapabilities } from '../contract/capabilities.js'
import { hostedField, hostedSpecFields, type HostedRequestedSpec } from './requested-spec.js'

export const HOSTED_CAPABILITIES: ProviderCapabilities = {
  runtimeClasses: ['container'],
  lifecycle: {
    preservesFilesystemOnStop: true,
    supportsMemoryPause: false,
    supportsArchive: false,
  },
  execution: { streaming: true, cancellation: true },
  files: {
    read: false,
    write: false,
    list: false,
    stat: false,
    makeDirectory: false,
    remove: false,
    move: false,
    checksum: false,
  },
  previews: { supported: false, authenticated: false, http: false, websocket: false },
  egressModes: ['open', 'restricted', 'blocked'],
  metadataSearch: true,
  secretExposureModes: ['unsupported'],
  limits: {
    maxCpuMillicores: null,
    maxMemoryBytes: null,
    maxDiskBytes: null,
    maxExecutionMilliseconds: 3_600_000,
    maxFileBytes: null,
    maxConcurrentExecutions: null,
    maxSandboxes: null,
    maxSandboxesPerSession: 1,
  },
}

export type SandboxRecord = HostedSandboxMapping

/** Builds a live mapping record, so every write has the same shape. */
export function recordFor(input: {
  readonly createdAt: string
  readonly hostedSandboxId?: string | undefined
  readonly hostedSessionId: string
  readonly localId: string
  readonly localProjectId: ProjectId
  readonly localSessionId: string
  readonly spec: SandboxSpec
  readonly updatedAt: string
}): SandboxRecord {
  return {
    deleted: false,
    stale: false,
    createdAt: input.createdAt,
    hostedSessionId: input.hostedSessionId,
    ...(input.hostedSandboxId === undefined ? {} : { hostedSandboxId: input.hostedSandboxId }),
    localId: SandboxIdSchema.parse(input.localId),
    localProjectId: input.localProjectId,
    localSessionId: SessionIdSchema.parse(input.localSessionId),
    spec: input.spec,
    updatedAt: input.updatedAt,
  }
}

const HOSTED_SECRET_REFERENCE_PREFIX = 'ocbox:'

/** Converts a stored hosted create body without emitting absent fields. */
export function wireCreateBody(body: HostedCreateBody): CreateSessionRequest {
  const spec = body.requestedSpec
  return {
    ...(spec === undefined
      ? {}
      : {
          requestedSpec: {
            ...(spec.lifetimeSeconds === undefined
              ? {}
              : { lifetimeSeconds: spec.lifetimeSeconds }),
            ...(spec.gpuType === undefined ? {} : { gpuType: spec.gpuType }),
            ...(spec.gpuCount === undefined ? {} : { gpuCount: spec.gpuCount }),
            ...(spec.sizeId === undefined ? {} : { sizeId: spec.sizeId }),
            ...(spec.diskGib === undefined ? {} : { diskGib: spec.diskGib }),
            ...(spec.cpu === undefined ? {} : { cpu: spec.cpu }),
            ...(spec.image === undefined ? {} : { image: spec.image }),
            ...(spec.memory === undefined ? {} : { memory: spec.memory }),
            ...(spec.region === undefined ? {} : { region: spec.region }),
            ...(spec.runtime === undefined ? {} : { runtime: spec.runtime }),
          },
        }),
    ...(body.secretReferenceIds === undefined
      ? {}
      : { secretReferenceIds: body.secretReferenceIds }),
  }
}

/** Unwraps only canonical `ocbox:` secret locators into hosted API ids. */
export function hostedSecretReferenceIds(specification: SandboxSpec): readonly string[] {
  return specification.environment.secretReferenceIds
    .filter((reference) => reference.startsWith(HOSTED_SECRET_REFERENCE_PREFIX))
    .map((reference) => reference.slice(HOSTED_SECRET_REFERENCE_PREFIX.length))
}

function hostedLifetimeMilliseconds(value: unknown): number | null {
  const seconds = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null
  const milliseconds = Math.ceil(seconds * 1000)
  return Number.isSafeInteger(milliseconds) && milliseconds > 0 ? milliseconds : null
}

/** Applies hosted scalar fields over the request without promoting unreported fields. */
function hostedEffectiveSpec(
  requested: SandboxSpec,
  effectiveSpec: Readonly<Record<string, unknown>> | null,
  requestedSpec: Readonly<Record<string, unknown>> | null,
): SandboxSpec | null {
  if (effectiveSpec !== null) {
    const complete = SandboxSpecSchema.safeParse(effectiveSpec)
    if (complete.success) return complete.data
  }
  const sources =
    effectiveSpec === null
      ? requestedSpec === null
        ? []
        : [requestedSpec]
      : requestedSpec === null
        ? [effectiveSpec]
        : [effectiveSpec, requestedSpec]
  const merged: SandboxSpec = { ...requested }
  let observed = false
  const cpu = hostedField(sources, 'cpu', hostedSpecFields.cpu)
  if (cpu !== null) {
    merged.cpu = { millicores: cpu }
    observed = true
  }
  const memory = hostedField(sources, 'memory', hostedSpecFields.memory)
  if (memory !== null) {
    merged.memory = { bytes: memory }
    observed = true
  }
  const image = hostedField(sources, 'image', hostedSpecFields.image)
  if (image !== null) {
    merged.image = image
    observed = true
  }
  const region = hostedField(sources, 'region', hostedSpecFields.region)
  if (region !== null) {
    merged.region = region
    observed = true
  }
  const maximumRuntime = hostedField(sources, 'lifetimeSeconds', hostedLifetimeMilliseconds)
  if (maximumRuntime !== null) {
    merged.lifecycle = { ...requested.lifecycle, maximumRuntimeMilliseconds: maximumRuntime }
    observed = true
  }
  if (!observed) return null
  const parsed = SandboxSpecSchema.safeParse(merged)
  return parsed.success ? parsed.data : null
}

/** Maps hosted fields to requested/effective specs with the host observation timestamp. */
export function hostedSpecification(
  requested: SandboxSpec,
  effectiveSpec: Readonly<Record<string, unknown>> | null,
  observedAt: string,
  requestedSpec: HostedRequestedSpec | undefined,
  sessionRequestedSpec: Readonly<Record<string, unknown>> | null,
): RequestedEffectiveSpec {
  if (effectiveSpec === null && sessionRequestedSpec === null) {
    return { effective: null, effectiveObservedAt: null, requested }
  }
  const effective = hostedEffectiveSpec(requested, effectiveSpec, sessionRequestedSpec)
  if (effective === null) {
    return { effective: null, effectiveObservedAt: null, requested }
  }
  const serverImage = hostedField(
    sessionRequestedSpec === null ? [] : [sessionRequestedSpec],
    'image',
    hostedSpecFields.image,
  )
  const serverRegion = hostedField(
    sessionRequestedSpec === null ? [] : [sessionRequestedSpec],
    'region',
    hostedSpecFields.region,
  )
  const serverLifetime = hostedField(
    sessionRequestedSpec === null ? [] : [sessionRequestedSpec],
    'lifetimeSeconds',
    hostedLifetimeMilliseconds,
  )
  const requestedLifetime =
    requestedSpec?.lifetimeSeconds === undefined
      ? null
      : hostedLifetimeMilliseconds(requestedSpec.lifetimeSeconds)
  const maximumRuntime = serverLifetime ?? requestedLifetime
  const requestedWithDefaults = {
    ...requested,
    ...(serverImage !== null
      ? { image: serverImage }
      : requestedSpec?.image === undefined
        ? { image: effective.image }
        : {}),
    ...(serverRegion !== null
      ? { region: serverRegion }
      : requestedSpec?.region === undefined
        ? { region: effective.region }
        : {}),
    ...(maximumRuntime === null
      ? {}
      : {
          lifecycle: { ...requested.lifecycle, maximumRuntimeMilliseconds: maximumRuntime },
        }),
  }
  return {
    effective,
    effectiveObservedAt: UtcTimestampSchema.parse(observedAt),
    requested: requestedWithDefaults,
  }
}
