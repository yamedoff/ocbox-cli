import { parse } from 'smol-toml'
import { type RefusalEnvelope, withRefusalEnvelope } from '../../api/client/errors.js'
import { newRequestId } from '../../auth/errors.js'
import { parseProjectConfig } from '../../config/index.js'
import type { RequestId } from '../../domain/ids.js'
import type { SandboxSpec } from '../../domain/spec.js'
import { ImageReferenceSchema } from '../../domain/spec.js'
import { OcboxError, type OcboxErrorCode } from '../../errors/index.js'
import { LocalOcboxError } from '../../errors/local-error.js'

/**
 * Hosted wire units: CPU cores and memory MiB, sent to the API as strings;
 * image is a reference string. The CLI config and `--memory` flag take bytes,
 * so both builders convert through `hostedMemoryMib`.
 */
export interface HostedRequestedSpec extends Record<string, unknown> {
  /** vCPU cores. */
  cpu?: number
  /** Memory to request, in whole MiB, the contract's unit. */
  memory?: number
  image?: string
  region?: string
  runtime?: string
  /** Box size id from the sizes list, and the lifetime asked for it, in seconds. */
  sizeId?: string
  lifetimeSeconds?: number
}

const BYTES_PER_MIB = 1024 ** 2

const MIB_PER_GIB = 1024

/**
 * Converts a memory amount in bytes to the MiB the create contract takes,
 * rounding a byte count between two MiB boundaries up so a request never asks
 * for less than configured. It never throws: a local command that only reads
 * the config (`ls`, `stop`, `destroy`) must keep working whatever the memory
 * setting is. The create path checks the value with `assertHostedMemoryMib`.
 */
export function hostedMemoryMib(bytes: number): number {
  return Math.ceil(bytes / BYTES_PER_MIB)
}

/**
 * The hosted create accepts memory only as a whole number of GiB, at least
 * 1 GiB (the server's `requestedMemoryMib`); anything else would be refused
 * remotely, so it is refused here first with the unit the customer typed.
 */
export function assertHostedMemoryMib(mib: number): void {
  if (Number.isSafeInteger(mib) && mib >= MIB_PER_GIB && mib % MIB_PER_GIB === 0) return
  // Raised before any request, so it never proves the service refused a key.
  throw new LocalOcboxError(
    new OcboxError({
      code: 'INVALID_SPEC',
      message: `Requested memory must be a whole number of GiB, at least 1 GiB; got ${mib} MiB.`,
      requestId: newRequestId(),
      details: {
        nextStep:
          'Pass --memory as a whole number of GiB in bytes (for example 4294967296 for 4 GiB), or set sandbox.resources.memoryBytes in opencloudbox.toml the same way.',
      },
    }),
  )
}

/**
 * The public view's largest MiB figure. The hosted Session lane answers memory
 * in MiB, and the vendored OpenAPI caps the custom-shape `memoryMib` query at
 * 262,144 MiB (256 GiB); a bare number at or below this ceiling is MiB, and a
 * larger one is a byte count. The ceiling is a unit discriminator, never a
 * limit the CLI enforces.
 */
const MAX_HOSTED_MEMORY_MIB = 262_144

const HOSTED_REGION_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/

/** Parses the hosted vCPU value (cores as a number or a decimal string). */
function hostedCpuMillicores(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null
    const millicores = Math.round(value * 1000)
    return Number.isSafeInteger(millicores) && millicores > 0 ? millicores : null
  }
  if (typeof value !== 'string') return null
  const text = value.trim()
  const milli = /^([0-9]+(?:\.[0-9]+)?)m$/.exec(text)
  if (milli?.[1] !== undefined) {
    const millicores = Number(milli[1])
    return Number.isSafeInteger(millicores) && millicores > 0 ? millicores : null
  }
  if (!/^[0-9]+(?:\.[0-9]+)?$/.test(text)) return null
  const millicores = Math.round(Number(text) * 1000)
  return Number.isSafeInteger(millicores) && millicores > 0 ? millicores : null
}

/**
 * Parses the hosted memory value into bytes. The public Session lane the
 * CLI's create and list use answers MiB, so that is how a bare number is
 * read; a number above the public MiB ceiling is read as a byte count instead.
 * Explicit units always win, and every unit is binary: `KB`/`MB`/`GB` are read
 * as `KiB`/`MiB`/`GiB` (1,024-based), matching the MiB the contract takes, so a
 * decimal reading can never make a value mean 4.8% less than it says.
 */
function hostedMemoryBytes(value: unknown): number | null {
  let amount: number
  let unit: string | null = null
  if (typeof value === 'number') {
    amount = value
  } else if (typeof value === 'string') {
    const match = /^([0-9]+(?:\.[0-9]+)?)\s*(B|KiB|MiB|GiB|KB|MB|GB)?$/i.exec(value.trim())
    if (match?.[1] === undefined) return null
    amount = Number(match[1])
    unit = match[2]?.toLowerCase() ?? null
  } else {
    return null
  }
  if (!Number.isFinite(amount) || amount <= 0) return null
  let bytes: number
  if (unit === 'b') bytes = amount
  else if (unit === 'kib' || unit === 'kb') bytes = amount * 1024
  else if (unit === 'mib' || unit === 'mb') bytes = amount * BYTES_PER_MIB
  else if (unit === 'gib' || unit === 'gb') bytes = amount * 1024 * BYTES_PER_MIB
  else bytes = amount <= MAX_HOSTED_MEMORY_MIB ? amount * BYTES_PER_MIB : amount
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null
}

function hostedImageReference(value: unknown): SandboxSpec['image'] | null {
  const parsed = ImageReferenceSchema.safeParse(
    typeof value === 'string' ? { kind: 'image', reference: value } : value,
  )
  return parsed.success ? parsed.data : null
}

function hostedRegion(value: unknown): string | null {
  return typeof value === 'string' && HOSTED_REGION_PATTERN.test(value) ? value : null
}

/**
 * Reads the first parsable value of one hosted field. The observed spec is
 * authoritative; the Session's requested spec is the fallback the server uses
 * to report the box it actually provisioned when the observed view is sparse.
 */
export function hostedField<T>(
  sources: readonly Readonly<Record<string, unknown>>[],
  key: string,
  parse: (value: unknown) => T | null,
): T | null {
  for (const source of sources) {
    if (!Object.hasOwn(source, key)) continue
    const parsed = parse(source[key])
    if (parsed !== null) return parsed
  }
  return null
}

export const hostedSpecFields = {
  cpu: hostedCpuMillicores,
  memory: hostedMemoryBytes,
  image: hostedImageReference,
  region: hostedRegion,
} as const

export function requestedSpecFromConfig(source: string): HostedRequestedSpec {
  const config = parseProjectConfig(source)
  const raw = parse(source) as {
    provider?: { region?: unknown; runtimeClass?: unknown }
    sandbox?: { image?: unknown; resources?: { cpuMillicores?: unknown; memoryBytes?: unknown } }
  }
  const maximumRuntime = config.lifecycle.maximumRuntimeMilliseconds
  return {
    ...(raw.sandbox?.resources?.cpuMillicores === undefined
      ? {}
      : { cpu: config.sandbox.resources.cpuMillicores / 1000 }),
    ...(raw.sandbox?.resources?.memoryBytes === undefined
      ? {}
      : { memory: hostedMemoryMib(config.sandbox.resources.memoryBytes) }),
    ...(raw.sandbox?.image === undefined ? {} : { image: config.sandbox.image.reference }),
    ...(raw.provider?.region === undefined ? {} : { region: config.provider.region }),
    ...(raw.provider?.runtimeClass === undefined ? {} : { runtime: config.provider.runtimeClass }),
    // The [lifecycle] block used to be parsed and dropped. The hosted API
    // takes one lifecycle input, the lifetime in whole seconds; idle stop and
    // auto-destroy are set by the service and have no request field.
    ...(maximumRuntime === undefined || maximumRuntime === null
      ? {}
      : { lifetimeSeconds: Math.ceil(maximumRuntime / 1000) }),
  }
}

/**
 * The resource flags a customer passed on the command line, as hosted request
 * fields. `--memory` is a byte count, so it is converted to the contract's MiB.
 */
export function requestedSpecFromFlags(flags: {
  readonly cpu?: number | undefined
  readonly memory?: number | undefined
  readonly image?: string | undefined
  readonly region?: string | undefined
  readonly runtime?: string | undefined
  readonly size?: string | undefined
  readonly lifetime?: number | undefined
}): HostedRequestedSpec {
  return {
    ...(flags.cpu === undefined ? {} : { cpu: flags.cpu }),
    ...(flags.memory === undefined ? {} : { memory: hostedMemoryMib(flags.memory) }),
    ...(flags.image === undefined ? {} : { image: flags.image }),
    ...(flags.region === undefined ? {} : { region: flags.region }),
    ...(flags.runtime === undefined ? {} : { runtime: flags.runtime }),
    ...(flags.size === undefined ? {} : { sizeId: flags.size }),
    ...(flags.lifetime === undefined ? {} : { lifetimeSeconds: flags.lifetime }),
  }
}

export const ADMISSION_MESSAGES: Readonly<Record<string, string>> = {
  spec_not_allowed:
    'The requested resources exceed your plan; remove resource overrides to use the free default.',
  admission_closed: 'New hosted sessions are temporarily unavailable; try again later.',
  user_active_limit:
    'You have reached your active session limit; stop an existing session and retry.',
  global_capacity: 'Hosted capacity is currently full; try again later.',
  budget_exhausted:
    'Your hosted usage budget is exhausted; check your account budget before retrying.',
}

const ADMISSION_CODES: Readonly<Record<string, OcboxErrorCode>> = {
  spec_not_allowed: 'INVALID_SPEC',
  admission_closed: 'PROVIDER_UNAVAILABLE',
  user_active_limit: 'USAGE_LIMIT',
  global_capacity: 'PROVIDER_CAPACITY',
  budget_exhausted: 'INSUFFICIENT_CREDITS',
}

export function admissionError(
  code: string | undefined,
  requestId: RequestId,
): OcboxError | undefined {
  const denial = code?.toLowerCase()
  if (!denial || !Object.hasOwn(ADMISSION_MESSAGES, denial)) return undefined
  const message = ADMISSION_MESSAGES[denial]
  if (message === undefined) return undefined
  return new OcboxError({
    code: ADMISSION_CODES[denial] ?? 'INVALID_SPEC',
    message,
    providerCode: denial,
    requestId,
  })
}

/** Refusals the hosted API names with a reason code when a size or lifetime is outside the plan. */
export const SIZE_REFUSAL_MESSAGES: Readonly<Record<string, string>> = {
  size_not_in_plan:
    'This box size is not available on your plan; run `ocbox sizes` to see the sizes you can use.',
  lifetime_over_limit:
    'The requested lifetime is longer than this size allows; run `ocbox sizes` to see the maximum lifetime of each size, then retry with a shorter --lifetime.',
}

/**
 * The refusal of a size or lifetime the plan does not allow. The catalogue
 * message is the fallback; every refusal field the server sent (its reason
 * code, next step, named limit and retry hint) rides along when the caller
 * passes the envelope, so the human line and `--json` details read the same
 * facts an admission refusal does.
 */
export function sizeRefusalError(
  reasonCode: string | undefined,
  requestId: RequestId,
  envelope?: RefusalEnvelope,
): OcboxError | undefined {
  if (reasonCode === undefined || !Object.hasOwn(SIZE_REFUSAL_MESSAGES, reasonCode))
    return undefined
  const message = SIZE_REFUSAL_MESSAGES[reasonCode]
  if (message === undefined) return undefined
  const error = new OcboxError({
    code: 'INVALID_SPEC',
    message,
    providerCode: reasonCode,
    requestId,
  })
  return envelope === undefined ? error : withRefusalEnvelope(error, { ...envelope, reasonCode })
}

export function friendlyAdmissionFailure(error: unknown): never {
  if (error instanceof OcboxError)
    throw admissionError(error.providerCode, error.requestId) ?? error
  throw error
}

/**
 * What a create leaves on the server's Session answer, as the public box view
 * reports it. The product repo's settlement
 * (`apps/api/src/adapters/objectSessionViews.ts`) keeps the size id and the
 * lifetime the create named on `requestedSpec`, and derives `effectiveSpec`
 * from the accepted birth: `cpu` in cores, `memory` in MiB, `region`,
 * `runtime`, `lifetimeSeconds` and, on a sized box, `sizeId`. The image is
 * never in either public map.
 *
 * The size id is only in the public view as long as the server keeps it: the
 * product trunk at `718f6d486` does, while `6fe1ef4f3` stripped it. A server
 * that strips it answers no `sizeId` to compare, so a box of a different size
 * is not excluded by the size. That only keeps an error Session in local state
 * for the customer to destroy; the check never adopts or destroys a box.
 */
export interface StoredSessionSpec {
  readonly requestedSpec: Readonly<Record<string, unknown>>
  readonly effectiveSpec: Readonly<Record<string, unknown>>
}

/**
 * Every byte count a hosted memory value can mean. The public Session lane the
 * CLI's create and list use answers MiB, so that is what a bare number there
 * means; the byte reading is kept alongside it as a defensive fallback, so the
 * comparison does not depend on which unit a value arrives in. Both readings
 * are returned so a comparison can accept the one that agrees, without turning
 * two different amounts into a match.
 */
function hostedMemoryByteReadings(value: unknown): readonly number[] {
  const asMib = hostedMemoryBytes(value)
  if (asMib === null) return []
  const amount = typeof value === 'number' ? value : Number(String(value).trim())
  if (!Number.isFinite(amount) || amount <= 0 || amount === asMib) return [asMib]
  return [asMib, amount]
}

/**
 * The fields the server keeps from the request and that still prove this box
 * is ours: the size and lifetime the create named (the journal's own record of
 * the request) and the resources the birth was accepted with.
 *
 * `cpu` is compared in cores: the create body sends a string (`"2"`) and the
 * view answers a number, so both are parsed to millicores first. A field the
 * server omits (a plan default nobody asked for) is not evidence either way.
 *
 * `memory` is compared by byte count, accepting either unit reading of each
 * side (MiB or bytes). The live lane answers MiB, while a request built from a
 * byte count (the pre-MiB request form) names bytes; the byte reading is kept
 * as a defensive fallback. Two different amounts never match under a shared
 * reading, so this does not widen the match to another box.
 *
 * `region` and `runtime` are deliberately not compared. The server answers the
 * region and runtime it placed the box in, not the request: the v2 generation
 * moves every CPU box to the v2 region, and the deployment's default fills the
 * runtime. Comparing them would stop the check from recognising the create
 * that set no region at all.
 *
 * A named size or lifetime must agree: the Session stores exactly what the
 * create named, so a different size or lifetime is another box. `image` is
 * never stored publicly, so it cannot be compared; the cpu and memory a create
 * with an image is born with still are.
 */
export function requestedSpecMatches(
  stored: StoredSessionSpec,
  requested: HostedRequestedSpec,
): boolean {
  const expectedCpu = requested.cpu === undefined ? null : hostedCpuMillicores(requested.cpu)
  if (expectedCpu !== null) {
    const observed = hostedField([stored.effectiveSpec], 'cpu', hostedCpuMillicores)
    if (observed !== null && observed !== expectedCpu) return false
  }
  if (requested.memory !== undefined) {
    const observed = hostedField([stored.effectiveSpec], 'memory', hostedMemoryBytes)
    if (observed !== null) {
      const wanted = hostedMemoryByteReadings(requested.memory)
      const seen = hostedMemoryByteReadings(observed)
      if (!wanted.some((bytes) => seen.includes(bytes))) return false
    }
  }
  if (requested.sizeId !== undefined) {
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    const observed = stored.requestedSpec['sizeId']
    if (typeof observed === 'string' && observed !== requested.sizeId) return false
  }
  if (requested.lifetimeSeconds !== undefined) {
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    const observed = stored.requestedSpec['lifetimeSeconds']
    if (typeof observed === 'number' && observed !== requested.lifetimeSeconds) return false
  }
  return true
}

/** The size facts the lifetime pre-check needs from `ocbox sizes`. */
export interface SizeLifetimeLimit {
  readonly id: string
  readonly maxLifetimeSeconds?: number | undefined
}

/**
 * Refuses a lifetime longer than the selected size allows before any create
 * request, so a known size never reaches the API's generic field error. The
 * message names the flag, the size maximum and the value the customer gave.
 */
export function assertLifetimeWithinSize(
  sizeId: string | undefined,
  lifetime: number | undefined,
  sizes: readonly SizeLifetimeLimit[],
): void {
  if (sizeId === undefined || lifetime === undefined) return
  const size = sizes.find((candidate) => candidate.id === sizeId)
  const maximum = size?.maxLifetimeSeconds
  if (size === undefined || maximum === undefined || lifetime <= maximum) return
  throw new OcboxError({
    code: 'INVALID_SPEC',
    message: `--lifetime ${lifetime} is longer than the ${size.id} size allows (maximum ${maximum} seconds); retry with a shorter --lifetime.`,
    requestId: newRequestId(),
    details: {
      nextStep: 'Run `ocbox sizes` to see each size maximum, then retry with a shorter --lifetime.',
    },
  })
}

/**
 * Reason codes a hosted create can answer with when it refuses the requested
 * specification or admission. These are definite refusals: no hosted Session
 * was created, so a failed create must not leave a selected error Session.
 */
const HOSTED_CREATE_REFUSAL_CODES: ReadonlySet<string> = new Set([
  ...Object.keys(ADMISSION_MESSAGES),
  ...Object.keys(SIZE_REFUSAL_MESSAGES),
  'api_request_field_invalid',
  'validation_error',
  'invalid_request',
  'gpu_budget_exhausted',
  'gpu_unavailable',
  'project_deleting',
  // Catalogue codes the adapter preserves when the hosted API refuses billing,
  // quota or admission before creating anything.
  'payment_required',
  'insufficient_credits',
  'usage_limit',
  'provider_quota',
  'plan_expired',
  'admission_unavailable',
  'account_store_full',
])

/** True when a create failure is a definite hosted refusal, not an unknown outcome. */
export function isHostedCreateRefusal(error: unknown): boolean {
  if (!(error instanceof OcboxError)) return false
  if (error.code === 'INVALID_SPEC' && error.providerCode === undefined) return true
  if (HOSTED_CREATE_REFUSAL_CODES.has(error.code.toLowerCase())) return true
  const providerCode = error.providerCode?.toLowerCase()
  return providerCode !== undefined && HOSTED_CREATE_REFUSAL_CODES.has(providerCode)
}
