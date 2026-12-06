import { z } from 'zod'
import { toRequestId } from '../api/client/errors.js'
import type { OcboxApiClient } from '../api/client/index.js'
import { OcboxError } from '../errors/index.js'
import { parseHostedResponse } from './response.js'

/**
 * The account's billing state as `GET /v1/billing` publishes it: the plan, how
 * it is paid, the credit and the box-hours this UTC month. Unknown fields are
 * dropped so a newer service never leaks one into CLI output, and every field
 * except the plan may be absent, which the human line shows as `-`.
 *
 * `billing` is the contract's closed enum: `allowance` (free monthly box-hours)
 * is the beta-free plan's mode, and refusing it made `ocbox wallet get` fail on
 * every account the service bills that way.
 */
export const BillingStateSchema = z.object({
  plan: z.string().min(1),
  billing: z.enum(['none', 'allowance', 'credit', 'exempt']).optional(),
  /** Micro-USD as a decimal string; may be negative while boxes run on debt. */
  creditMicroUsd: z
    .string()
    .regex(/^-?[0-9]{1,30}$/)
    .optional(),
  /** Box-hours this UTC month, to one decimal. */
  boxHoursUsed: z.number().nonnegative().optional(),
  /** The plan's monthly box-hours, or null when it has no cap. */
  boxHoursCap: z.number().nonnegative().nullable().optional(),
  maxActiveBoxes: z.number().int().nonnegative().optional(),
  month: z
    .string()
    .regex(/^[0-9]{4}-[0-9]{2}$/)
    .optional(),
})
export type BillingState = z.infer<typeof BillingStateSchema>

/** The stable reason code for a deployment that serves no billing route. */
export const BILLING_NOT_ENABLED_REASON = 'cli_billing_not_enabled' as const

/**
 * Reads the account's billing state. The contract answers 404 when the
 * deployment has no billing at all, which is a capability fact rather than a
 * missing resource, so it becomes a local refusal instead of the generic
 * not-found mapping.
 */
export async function getBillingState(
  api: OcboxApiClient,
  signal?: AbortSignal,
): Promise<{ readonly billing: BillingState }> {
  const response = await api.getBilling(signal)
  if (response.status === 404) {
    throw new OcboxError({
      code: 'CAPABILITY_UNSUPPORTED',
      message: 'Billing is not enabled for this deployment',
      requestId: toRequestId(response.requestId),
      details: { reasonCode: BILLING_NOT_ENABLED_REASON },
    })
  }
  const { resource } = parseHostedResponse(
    api,
    'billing.get',
    response,
    [200],
    BillingStateSchema,
    'billing',
  )
  return { billing: resource }
}

/**
 * Micro-USD to an exact dollar string: six places when the amount needs them,
 * at least two otherwise. BigInt keeps a long published amount exact.
 */
export function microUsdToUsd(microUsd: string): string {
  const value = BigInt(microUsd)
  const negative = value < 0n
  const absolute = negative ? -value : value
  const whole = absolute / 1_000_000n
  const fraction = (absolute % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '')
  const digits = fraction.length < 2 ? fraction.padEnd(2, '0') : fraction
  return `${negative ? '-' : ''}$${whole.toString()}.${digits}`
}

function text(value: string | number | undefined): string {
  return value === undefined ? '-' : String(value)
}

function capText(cap: number | null | undefined): string {
  if (cap === undefined) return '-'
  return cap === null ? 'no cap' : String(cap)
}

/** Human billing state: every published number on one line. */
export function billingLine(state: BillingState): string {
  const credit = state.creditMicroUsd === undefined ? '-' : microUsdToUsd(state.creditMicroUsd)
  return [
    `plan ${state.plan}`,
    `billing ${text(state.billing)}`,
    `credit ${credit}`,
    `box-hours ${text(state.boxHoursUsed)} of ${capText(state.boxHoursCap)}`,
    `max boxes at once ${text(state.maxActiveBoxes)}`,
    `month ${text(state.month)}`,
  ].join('; ')
}
