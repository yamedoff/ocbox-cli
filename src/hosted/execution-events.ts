import { z } from 'zod'
import type { OcboxApiClient } from '../api/client/index.js'
import { parseHostedResponse } from './response.js'

/**
 * One retained execution event, as the REST route publishes it. `sequence` is
 * the event's own cursor; it is what `afterSequence` names on the next read.
 */
export const ExecutionEventSchema = z.strictObject({
  sequence: z.number().int().min(0),
  at: z.iso.datetime({ offset: true }),
  kind: z.enum(['started', 'stdout', 'stderr', 'progress', 'completed', 'failed', 'cancelled']),
  stream: z.enum(['stdout', 'stderr']).nullable(),
  message: z.string().max(8192),
})
export type ExecutionEvent = z.infer<typeof ExecutionEventSchema>
export const ExecutionEventPageSchema = z.strictObject({
  data: z.array(ExecutionEventSchema),
  nextCursor: z.string().nullable(),
})
export type ExecutionEventPage = z.infer<typeof ExecutionEventPageSchema>

/** The default page size and cap `execution_events` uses, in MCP's own units. */
export const EXECUTION_EVENTS_DEFAULT_LIMIT = 100
/** Bounds how many server pages one read walks, like the MCP tool's single page. */
const MAX_SERVER_PAGES = 50
const TERMINAL_KINDS: ReadonlySet<ExecutionEvent['kind']> = new Set([
  'completed',
  'failed',
  'cancelled',
])

/** This command's cursor: the last sequence already read, like MCP `afterSequence`. */
export interface ExecutionEventsInput {
  readonly afterSequence?: number | undefined
  readonly limit?: number | undefined
}

export interface ExecutionEventsView {
  readonly events: readonly ExecutionEvent[]
  /** The cursor to pass as `--after-sequence` on the next read. */
  readonly nextAfterSequence: number
  /** True while the command runs or a page remains, like MCP's `more`. */
  readonly more: boolean
}

/**
 * One page of retained events after `afterSequence`, in sequence order. Unlike
 * `ocbox logs`, this reads events while a command is still running, so a long
 * command can be tailed; the final stdout and stderr remain in `ocbox logs`.
 *
 * The server pages its own retained list with an opaque cursor; this walks
 * those pages until it holds one page of events past the sequence cursor (or
 * the list ends), so `afterSequence` survives the server's page boundaries.
 */
export async function listExecutionEventPage(
  api: OcboxApiClient,
  executionId: string,
  input: ExecutionEventsInput = {},
  signal?: AbortSignal,
): Promise<ExecutionEventsView> {
  const after = input.afterSequence ?? 0
  const limit = input.limit ?? EXECUTION_EVENTS_DEFAULT_LIMIT
  const unread: ExecutionEvent[] = []
  let cursor: string | null = null
  for (let page = 0; page < MAX_SERVER_PAGES; page += 1) {
    const response = await api.generated.listExecutionEvents({
      path: { executionId },
      query: { limit, ...(cursor === null ? {} : { cursor }) },
      ...(signal === undefined ? {} : { signal }),
    })
    const parsed = parseHostedResponse(
      api,
      'execution.events',
      response,
      [200],
      ExecutionEventPageSchema,
      'execution events',
    )
    for (const event of parsed.resource.data) {
      if (event.sequence > after) unread.push(event)
    }
    cursor = parsed.resource.nextCursor
    if (cursor === null || unread.length > limit) break
  }
  const events = unread.slice(0, limit)
  const nextAfterSequence = events.at(-1)?.sequence ?? after
  // More remains when the collected page was cut short, when the server's
  // cursor had not ended (the page cap stopped the walk), or when a full page
  // holds no terminal event (a command still writing), like MCP's `more`.
  const more =
    unread.length > events.length ||
    cursor !== null ||
    (events.length === limit && !TERMINAL_KINDS.has(events.at(-1)?.kind ?? 'started'))
  return { events, nextAfterSequence, more }
}

/** One line per event: sequence, kind, stream and the event's text. */
export function executionEventLine(event: ExecutionEvent): string {
  const stream = event.stream === null ? '' : ` ${event.stream}`
  return `${event.sequence}  ${event.at}  ${event.kind}${stream}  ${event.message}`
}
