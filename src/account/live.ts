import { StringDecoder } from 'node:string_decoder'

/** The answer of a start or a read, as events while they happen. */
export type LiveEvent =
  /** Always the first one: the command that is being shown. */
  | { readonly event: 'execution'; readonly data: { readonly execution: { readonly id: string } } }
  /** A piece as it was printed; `position` is the place after it. */
  | { readonly event: 'output'; readonly position: string | undefined; readonly data: Piece }
  /** Some output was dropped here, because it came faster than it could be sent. */
  | { readonly event: 'gap'; readonly position: string | undefined }
  | { readonly event: 'end'; readonly data: { readonly execution: EndedExecution } }
  | { readonly event: 'interrupted'; readonly data: Interruption }

/** Text, or base64 for bytes that are no whole text. */
export type Piece = { readonly stream: 'stdout' | 'stderr' } & (
  | { readonly text: string }
  | { readonly base64: string }
)
export interface EndedExecution {
  readonly id: string
  readonly state: string
  readonly exitCode: number | null
  readonly failureKind: string | null
}
export interface Interruption {
  readonly reason: string
  readonly resumable: boolean
  readonly message: string
}

/**
 * Reads server-sent events. A connection that breaks just ends them, like one that is closed: only
 * an `end` or an `interrupted` says that nothing is missing.
 */
export async function* readEvents(body: AsyncIterable<Buffer>): AsyncGenerator<LiveEvent> {
  const decoder = new StringDecoder('utf8')
  const chunks = body[Symbol.asyncIterator]()
  let text = ''
  try {
    for (;;) {
      const next = await chunks.next().catch(() => ({ done: true as const, value: undefined }))
      if (next.done === true) return
      text += decoder.write(next.value)
      let from = 0
      for (let end = text.indexOf('\n\n'); end !== -1; end = text.indexOf('\n\n', from)) {
        const fields = new Map<string, string>()
        for (const line of text.slice(from, end).split('\n')) {
          const colon = line.indexOf(': ')
          // A line that starts with a colon only keeps the connection open.
          if (colon > 0) fields.set(line.slice(0, colon), line.slice(colon + 2))
        }
        from = end + 2
        const event = fields.get('event')
        if (event !== undefined)
          yield {
            event,
            position: fields.get('id'),
            data: JSON.parse(fields.get('data') ?? 'null'),
          } as LiveEvent
      }
      text = text.slice(from)
    }
  } finally {
    await chunks.return?.().catch(() => undefined)
  }
}
