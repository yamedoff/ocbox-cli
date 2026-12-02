import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  collectExecutionEvents,
  DEFAULT_EXECUTION_POLL_MAX_MILLISECONDS,
  DEFAULT_EXECUTION_POLL_MILLISECONDS,
  nextExecutionPollMilliseconds,
} from '../../src/providers/ocbox/executions.js'
import { jsonResponse, seededApi } from './doubles.js'

// The execution poll loop must not read the execution resource on every empty
// event page: the server commits a command's end and its terminal event in one
// write, so the event page alone can report every ending. A run with no new
// output backs off from the base cadence instead of a fixed 250 ms, and new
// output resets it, so a chatty command still streams promptly (OCB-K6).
//
// Fake timers drive the collector's default sleep: each regenerated wait is
// advanced through `vi.advanceTimersByTimeAsync`, and the sleeps the loop asked
// for are recovered from the fake clock's elapsed time between requests.

const STARTED_AT = '2026-09-12T10:00:00.000Z'
const EVENT_AT = '2026-09-12T10:00:01.000Z'

interface RouteCall {
  readonly path: string
  /** The fake clock's time when the request reached the API double. */
  readonly at: number
}

function executionFixture(state: string, overrides: Record<string, unknown> = {}) {
  return {
    command: 'sleep 30',
    createdAt: STARTED_AT,
    exitCode: state === 'completed' ? 0 : null,
    failure: null,
    failureKind: null,
    id: 'exec_hosted_1',
    outputBytes: 0,
    outputLimitBytes: 1_048_576,
    sandboxId: 'sbx_hosted_1',
    sessionId: 'sess_hosted_1',
    state,
    truncated: false,
    updatedAt: EVENT_AT,
    ...overrides,
  }
}

function completedResult() {
  return {
    kind: 'command',
    exitCode: 0,
    outputBytes: 0,
    outputLimitBytes: 1_048_576,
    stderr: '',
    stdout: '',
    truncated: false,
    encoding: { stdout: 'utf-8', stderr: 'utf-8' },
  }
}

function stdoutEvent(sequence: number, message: string) {
  return { at: EVENT_AT, kind: 'stdout', message, sequence, stream: 'stdout' }
}

function terminalEvent(sequence: number, kind: 'completed' | 'failed' | 'cancelled') {
  return { at: EVENT_AT, kind, message: '', sequence, stream: null }
}

/**
 * Collects the gap the loop waited between the request at index `index` and
 * the next one. The first entry has no predecessor and reports 0.
 */
function waitBefore(calls: readonly RouteCall[], index: number): number {
  const previous = calls[index - 1]
  const current = calls[index]
  if (previous === undefined || current === undefined) return 0
  return current.at - previous.at
}

const NOMINAL_START = new Date('2026-09-12T10:00:00.000Z').valueOf()

afterEach(() => {
  vi.useRealTimers()
})

/**
 * Runs the collector under fake timers, answering each request with the
 * scripted handler and advancing the fake clock whenever the loop sleeps.
 *
 * Vitest's fake clock does not intercept `node:timers/promises`, so the
 * collector is given a sleep built on the faked global `setTimeout`; the
 * cadence under test is the loop's own, not the timer implementation's. The
 * collector's own clock is the fake one with a nominal start, so its deadline
 * never depends on the host's wall time.
 */
async function collectUnderFakeClock(
  handler: (input: string | URL | Request) => Promise<Response>,
  options: { deadlineMilliseconds?: number } = {},
): Promise<{ calls: RouteCall[]; error: unknown; settledAt: number }> {
  vi.useFakeTimers({ now: NOMINAL_START })
  const calls: RouteCall[] = []
  const { api } = await seededApi((input) => {
    calls.push({ at: Date.now(), path: String(input) })
    return handler(input)
  })
  const pending = collectExecutionEvents(api, 'exec_hosted_1', {
    ...options,
    now: () => Date.now(),
    sleep: (milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
  })
  // Observe the settlement without letting the loop's own rejection go
  // unhandled here; the caller's `await pending` still throws it.
  const outcome = pending.then(
    () => null,
    (error: unknown) => error,
  )
  // Advance until the loop settles; each step lets the fake clock fire the
  // wait the loop just asked for and flushes the request the wait wakes.
  for (let step = 0; ; step += 1) {
    const settled = await Promise.race([
      outcome.then(() => true),
      vi.advanceTimersByTimeAsync(1).then(() => false),
    ])
    if (settled) break
    if (step >= 10_000) throw new Error('collector did not settle')
  }
  const error = await outcome
  return { calls, error, settledAt: Date.now() - NOMINAL_START }
}

describe('execution poll cadence', () => {
  it('grows the empty-page wait from the base and caps it idle', () => {
    expect(nextExecutionPollMilliseconds(undefined)).toBe(DEFAULT_EXECUTION_POLL_MILLISECONDS)
    expect(nextExecutionPollMilliseconds(140)).toBe(224)
    let wait = DEFAULT_EXECUTION_POLL_MILLISECONDS
    for (let pages = 0; pages < 40; pages += 1) wait = nextExecutionPollMilliseconds(wait)
    expect(wait).toBe(DEFAULT_EXECUTION_POLL_MAX_MILLISECONDS)
    // Reset after output: the base again.
    expect(nextExecutionPollMilliseconds(undefined)).toBe(DEFAULT_EXECUTION_POLL_MILLISECONDS)
  })

  it('does not read the execution resource on every empty event page', async () => {
    // Four empty pages precede the end, which arrives on the fifth page as a
    // terminal event, exactly as the server writes it.
    let pages = 0
    const { calls } = await collectUnderFakeClock(async (input) => {
      const url = String(input)
      if (url.includes('/events')) {
        pages += 1
        if (pages < 5) return jsonResponse({ data: [], nextCursor: null })
        return jsonResponse({ data: [terminalEvent(3, 'completed')], nextCursor: null })
      }
      if (url.includes('/result')) return jsonResponse(completedResult())
      return jsonResponse(executionFixture(pages < 5 ? 'running' : 'completed'))
    })
    const eventPages = calls.filter((call) => call.path.includes('/events')).length
    const stateReads = calls.filter((call) =>
      /\/v1\/executions\/[^/]+$/.test(new URL(call.path).pathname),
    ).length
    expect(eventPages).toBe(5)
    // The end was in the page, so no state read was needed to see it.
    expect(stateReads).toBe(0)
    // The waits grow from the base: 125, 200, 320, then the 500 ms ceiling.
    const gaps = calls.map((_call, index) => waitBefore(calls, index))
    const pageGaps = calls
      .map((call, index) => (call.path.includes('/events') ? gaps[index] : null))
      .filter((gap): gap is number => gap !== null)
    expect(pageGaps.slice(1)).toEqual([125, 200, 320, 500])
  })

  it('keeps the base cadence while a run produces output', async () => {
    // Every page for the first second carries a stdout line, so the wait
    // resets to the base each time; a chatty command is followed at the fast
    // cadence rather than the idle one it would reach unaided.
    const NOVEL_OUTPUT_MS = 1_000
    let pages = 0
    const { calls } = await collectUnderFakeClock(async (input) => {
      const url = String(input)
      if (url.includes('/events')) {
        pages += 1
        const output = pages === 1 ? stdoutEvent(0, 'hello\n') : stdoutEvent(pages, `${pages}\n`)
        if (Date.now() - NOMINAL_START < NOVEL_OUTPUT_MS)
          return jsonResponse({ data: [output], nextCursor: null })
        return jsonResponse({ data: [terminalEvent(pages + 1, 'completed')], nextCursor: null })
      }
      if (url.includes('/result')) return jsonResponse(completedResult())
      return jsonResponse(executionFixture('running'))
    })
    const chattyGaps = calls
      .map((call, index) => ({ at: call.at - NOMINAL_START, gap: waitBefore(calls, index) }))
      .filter((call) => call.at < NOVEL_OUTPUT_MS && call.gap > 0)
    // Inside one second a reset cadence polls at least eight times; an idle
    // cadence from 125 ms (125, 200, 320, 512, then the cap) fits only four
    // waits, so the count and the exact base gap both prove the reset.
    expect(chattyGaps.length).toBeGreaterThanOrEqual(7)
    for (const { gap } of chattyGaps) expect(gap).toBe(DEFAULT_EXECUTION_POLL_MILLISECONDS)
  })

  it('probes a chatty stream once every eight pages, not on every output page', async () => {
    // A command that writes a stdout line on every page for thirty pages and
    // only then reports its end: the probe clock counts pages, so it fires on
    // pages 8, 16 and 24, and the terminal event on page 30 finishes without a
    // state read. Counting empty pages instead resets on every output page and
    // probes every time.
    let pages = 0
    const { calls } = await collectUnderFakeClock(async (input) => {
      const url = String(input)
      if (url.includes('/events')) {
        pages += 1
        if (pages < 30)
          return jsonResponse({ data: [stdoutEvent(pages, `${pages}\n`)], nextCursor: null })
        return jsonResponse({ data: [terminalEvent(pages, 'completed')], nextCursor: null })
      }
      if (url.includes('/result')) return jsonResponse(completedResult())
      return jsonResponse(executionFixture('running'))
    })
    const eventPages = calls.filter((call) => call.path.includes('/events')).length
    const stateReads = calls.filter((call) =>
      /\/v1\/executions\/[^/]+$/.test(new URL(call.path).pathname),
    ).length
    expect(eventPages).toBe(30)
    expect(stateReads).toBe(3)
  })

  it('notices a chatty stream whose terminal event never arrives before the deadline', async () => {
    // Every page carries output, but the journal never shows the end; the
    // state reads say completed. Counting empty pages would push the first
    // probe past the deadline (no page here is empty), so the run would time
    // out at 60 s instead of finishing after the eighth page.
    let pages = 0
    const { calls, error, settledAt } = await collectUnderFakeClock(
      async (input) => {
        const url = String(input)
        if (url.includes('/events')) {
          pages += 1
          return jsonResponse({ data: [stdoutEvent(pages, `${pages}\n`)], nextCursor: null })
        }
        if (url.includes('/result')) return jsonResponse(completedResult())
        return jsonResponse(executionFixture('completed'))
      },
      { deadlineMilliseconds: 60_000 },
    )
    expect(error).toBeNull()
    expect(settledAt).toBeLessThan(2_000)
    // Eight pages carry output; the probe after the eighth reads the terminal
    // state, the drain reads one more page and the result follows.
    expect(calls.filter((call) => call.path.includes('/events')).length).toBe(9)
    expect(
      calls.filter((call) => /\/v1\/executions\/[^/]+$/.test(new URL(call.path).pathname)).length,
    ).toBe(1)
  })

  it.each([
    ['completed', 'completed'],
    ['cancelled', 'cancelled'],
    ['failed', 'failed'],
  ] as const)('detects a %s ending from its terminal event alone', async (kind, state) => {
    const { calls } = await collectUnderFakeClock(async (input) => {
      const url = String(input)
      if (url.includes('/events'))
        return jsonResponse({ data: [terminalEvent(1, kind)], nextCursor: null })
      if (url.includes('/result')) return jsonResponse(completedResult())
      return jsonResponse(executionFixture(state))
    })
    const stateReads = calls.filter((call) =>
      /\/v1\/executions\/[^/]+$/.test(new URL(call.path).pathname),
    ).length
    expect(stateReads).toBe(0)
  })

  it('probes the execution state after a run of empty pages and honours a terminal answer', async () => {
    // The journal is present but empty: the events route answers, yet no page
    // ever carries the terminal event, so the eighth empty page's probe reads
    // the terminal state.
    const { calls } = await collectUnderFakeClock(async (input) => {
      const url = String(input)
      if (url.includes('/events')) return jsonResponse({ data: [], nextCursor: null })
      if (url.includes('/result')) return jsonResponse(completedResult())
      return jsonResponse(executionFixture('completed'))
    })
    const eventPages = calls.filter((call) => call.path.includes('/events')).length
    const stateReads = calls.filter((call) =>
      /\/v1\/executions\/[^/]+$/.test(new URL(call.path).pathname),
    ).length
    // Eight empty pages, the terminal probe's state read, the drain page and
    // the result read; no per-poll state reads.
    expect(eventPages).toBe(9)
    expect(stateReads).toBe(1)
  })

  it('probes while a backlog keeps every page on a continuation cursor', async () => {
    // A backlog of stored events pages through cursors: every page but the
    // last has a non-null nextCursor, so it never reaches the `nextCursor ===
    // null` branch. The probe must still fire every eight pages, or a lost
    // terminal event is only found once the backlog drains.
    let pages = 0
    const { calls } = await collectUnderFakeClock(async (input) => {
      const url = String(input)
      if (url.includes('/events')) {
        pages += 1
        if (pages <= 30)
          return jsonResponse({
            data: [stdoutEvent(pages, `${pages}\n`)],
            nextCursor: `cursor-${pages + 1}`,
          })
        return jsonResponse({ data: [terminalEvent(pages, 'completed')], nextCursor: null })
      }
      if (url.includes('/result')) return jsonResponse(completedResult())
      return jsonResponse(executionFixture('running'))
    })
    const eventPages = calls.filter((call) => call.path.includes('/events')).length
    const stateReads = calls.filter((call) =>
      /\/v1\/executions\/[^/]+$/.test(new URL(call.path).pathname),
    ).length
    // Pages 8, 16 and 24 are probe turns while cursors continue; the terminal
    // event on page 31 ends the run.
    expect(eventPages).toBe(31)
    expect(stateReads).toBe(3)
  })

  it('reports a timeout within one wait of the deadline, not one probe cycle later', async () => {
    // Empty pages forever and a deadline of 900 ms: the waits (125, 200, 320)
    // leave 255 ms, and the next would be 500, so an unclipped wait would
    // detect the deadline at 1145 ms instead of 900. The eighth empty page
    // (the probe turn) is nowhere near, so only the per-turn check with a
    // clipped wait can end this run on time.
    const deadlineMilliseconds = 900
    const { calls, error, settledAt } = await collectUnderFakeClock(
      async () => jsonResponse({ data: [], nextCursor: null }),
      { deadlineMilliseconds },
    )
    expect(error).toMatchObject({ code: 'OPERATION_TIMEOUT' })
    expect(settledAt).toBe(deadlineMilliseconds)
    const lastCall = calls.at(-1)
    expect(lastCall).toBeDefined()
    const lastCallAt = (lastCall?.at ?? 0) - NOMINAL_START
    expect(lastCallAt).toBe(645)
    // Pages at 0, 125, 325 and 645: no further request is sent past the deadline.
    const eventPages = calls.filter((call) => call.path.includes('/events')).length
    expect(eventPages).toBe(4)
    const stateReads = calls.filter((call) =>
      /\/v1\/executions\/[^/]+$/.test(new URL(call.path).pathname),
    ).length
    expect(stateReads).toBe(0)
  })
})
