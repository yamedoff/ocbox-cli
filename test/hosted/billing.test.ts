import { describe, expect, it } from 'vitest'
import { newRequestId } from '../../src/auth/errors.js'
import { OcboxError } from '../../src/errors/index.js'
import {
  BILLING_NOT_ENABLED_REASON,
  BillingStateSchema,
  billingLine,
  microUsdToUsd,
} from '../../src/hosted/billing.js'

describe('BillingStateSchema', () => {
  it('parses the published state exactly', () => {
    const parsed = BillingStateSchema.parse({
      plan: 'starter',
      billing: 'credit',
      creditMicroUsd: '5990000',
      boxHoursUsed: 12.5,
      boxHoursCap: 100,
      maxActiveBoxes: 4,
      month: '2026-12',
    })
    expect(parsed.creditMicroUsd).toBe('5990000')
    expect(parsed.boxHoursCap).toBe(100)
  })

  it('accepts a state with only the plan and drops unknown fields', () => {
    const parsed = BillingStateSchema.parse({ plan: 'none', futureField: 'ignored' })
    expect(parsed).toEqual({ plan: 'none' })
  })

  it('accepts an uncapped plan and a negative credit balance', () => {
    const parsed = BillingStateSchema.parse({
      plan: 'payg',
      creditMicroUsd: '-1',
      boxHoursCap: null,
    })
    expect(parsed.boxHoursCap).toBeNull()
    expect(parsed.creditMicroUsd).toBe('-1')
  })

  it('accepts the allowance billing mode the beta-free plan publishes', () => {
    const parsed = BillingStateSchema.parse({
      plan: 'beta-free',
      billing: 'allowance',
      boxHoursUsed: 3.5,
      boxHoursCap: 50,
      month: '2026-12',
    })
    expect(parsed.billing).toBe('allowance')
    expect(billingLine(parsed)).toContain('billing allowance')
  })

  it('rejects a state the contract cannot mean', () => {
    expect(BillingStateSchema.safeParse({}).success).toBe(false)
    expect(BillingStateSchema.safeParse({ plan: '' }).success).toBe(false)
    expect(BillingStateSchema.safeParse({ plan: 'payg', billing: 'annual' }).success).toBe(false)
    expect(BillingStateSchema.safeParse({ plan: 'payg', creditMicroUsd: '12.5' }).success).toBe(
      false,
    )
    expect(BillingStateSchema.safeParse({ plan: 'payg', boxHoursUsed: -1 }).success).toBe(false)
    expect(BillingStateSchema.safeParse({ plan: 'payg', month: '2026-1' }).success).toBe(false)
  })
})

describe('microUsdToUsd', () => {
  it.each([
    ['0', '$0.00'],
    ['1000000', '$1.00'],
    ['500000', '$0.50'],
    ['12345678', '$12.345678'],
    ['5990000', '$5.99'],
    ['1', '$0.000001'],
    ['-500000', '-$0.50'],
    ['-12345678', '-$12.345678'],
  ])('renders %s micro-USD as %s', (micro, expected) => {
    expect(microUsdToUsd(micro)).toBe(expected)
  })

  it('keeps an amount larger than a safe integer exact', () => {
    expect(microUsdToUsd('9007199254740993000000')).toBe('$9007199254740993.00')
    expect(microUsdToUsd('1000000000001')).toBe('$1000000.000001')
  })
})

describe('billingLine', () => {
  it('renders every published number', () => {
    expect(
      billingLine({
        plan: 'starter',
        billing: 'credit',
        creditMicroUsd: '5990000',
        boxHoursUsed: 12.5,
        boxHoursCap: 100,
        maxActiveBoxes: 4,
        month: '2026-12',
      }),
    ).toBe(
      'plan starter; billing credit; credit $5.99; box-hours 12.5 of 100; max boxes at once 4; month 2026-12',
    )
  })

  it('shows missing optional fields as - and null as no cap', () => {
    expect(billingLine({ plan: 'none' })).toBe(
      'plan none; billing -; credit -; box-hours - of -; max boxes at once -; month -',
    )
    expect(billingLine({ plan: 'payg', boxHoursCap: null })).toContain('box-hours - of no cap')
  })
})

describe('billing refusal reason', () => {
  it('names the stable reason code and a clear message', () => {
    const error = new OcboxError({
      code: 'CAPABILITY_UNSUPPORTED',
      message: 'Billing is not enabled for this deployment',
      requestId: newRequestId(),
      details: { reasonCode: BILLING_NOT_ENABLED_REASON },
    })
    expect(error.details?.['reasonCode']).toBe('cli_billing_not_enabled')
  })
})
