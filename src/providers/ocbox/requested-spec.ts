import { parse } from 'smol-toml'
import { type RefusalEnvelope, withRefusalEnvelope } from '../../api/client/errors.js'
import { newRequestId } from '../../auth/errors.js'
import { parseProjectConfig } from '../../config/index.js'
import type { RequestId } from '../../domain/ids.js'
import { OcboxError, type OcboxErrorCode } from '../../errors/index.js'

/**
 * Hosted wire units: CPU cores and memory MiB, sent to the API as strings;
 * image is a reference string. The CLI config and `--memory` flag take bytes,
 * so both builders convert through `hostedMemoryMib`.
 */
export interface HostedRequestedSpec extends Record<string, unknown> {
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
  throw new OcboxError({
    code: 'INVALID_SPEC',
    message: `Requested memory must be a whole number of GiB, at least 1 GiB; got ${mib} MiB.`,
    requestId: newRequestId(),
    details: {
      nextStep:
        'Pass --memory as a whole number of GiB in bytes (for example 4294967296 for 4 GiB), or set sandbox.resources.memoryBytes in opencloudbox.toml the same way.',
    },
  })
}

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
 * Compares the requested spec the API stored on a Session with the spec this
 * login asked for. The API keeps every field as a string; booleans are not
 * comparable, so a field the request omitted is ignored. Used only as evidence
 * that a failed create may have left a box behind, where a false "none" is
 * safe and a false "exists" only keeps a Session the user can destroy.
 */
export function requestedSpecMatches(
  stored: Readonly<Record<string, unknown>>,
  requested: HostedRequestedSpec,
): boolean {
  for (const [key, value] of Object.entries(requested)) {
    if (value === undefined || value === null) continue
    const observed = stored[key]
    if (observed !== undefined && String(observed) !== String(value)) return false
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
