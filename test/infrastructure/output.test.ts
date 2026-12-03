import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { OcboxError } from '../../src/errors/index.js'
import { flushStream } from '../../src/output/flush.js'
import { OutputWriter } from '../../src/output/index.js'
import {
  REDACTED_VALUE,
  redactForOutput,
  sanitizeTelemetryPayload,
} from '../../src/security/index.js'

class MemoryStream {
  readonly isTTY: boolean
  value = ''

  constructor(isTTY: boolean) {
    this.isTTY = isTTY
  }

  write(chunk: string): void {
    this.value += chunk
  }
}

const FIXED_NOW = () => new Date('2026-09-04T12:00:00.000Z')

describe('OutputWriter', () => {
  it('preserves public URLs while redacting standalone Windows and Unix paths', () => {
    expect(redactForOutput('https://preview.example.test/workspace')).toBe(
      'https://preview.example.test/workspace',
    )
    expect(redactForOutput('See https://docs.example.test/a and http://localhost:8080/a')).toBe(
      'See https://docs.example.test/a and http://localhost:8080/a',
    )
    expect(redactForOutput('C:\\Users\\Ada\\file')).toBe('[LOCAL_PATH]')
    expect(redactForOutput('/home/ada/file')).toBe('[LOCAL_PATH]')
  })

  it.each([
    'Authorization: Basic dXNlcjpwYXNz',
    'Proxy-Authorization: custom private-value',
    'Cookie: session=private-value',
    'Set-Cookie: session=private-value; Secure',
    'https://user:private-value@example.test/',
  ])('redacts credential-bearing diagnostic strings: %s', (message) => {
    const stderr = new MemoryStream(false)
    const writer = new OutputWriter({ mode: 'human', stdout: new MemoryStream(false), stderr })
    writer.error(new Error(message))
    expect(stderr.value.trim()).toBe('[REDACTED]')
  })

  it('emits a stable pretty JSON envelope', () => {
    const stdout = new MemoryStream(false)
    const writer = new OutputWriter({
      mode: 'json',
      stdout,
      stderr: new MemoryStream(false),
      now: FIXED_NOW,
    })

    writer.result('session.selected', { sessionId: 'session-safe', active: true })

    expect(stdout.value).toMatchInlineSnapshot(`
      "{
        \"data\": {
          \"active\": true,
          \"sessionId\": \"session-safe\"
        },
        \"kind\": \"result\",
        \"name\": \"session.selected\",
        \"schemaVersion\": 1,
        \"timestamp\": \"2026-09-04T12:00:00.000Z\"
      }
      "
    `)
  })

  it('emits one compact envelope per JSONL event', () => {
    const stdout = new MemoryStream(false)
    const writer = new OutputWriter({
      mode: 'jsonl',
      stdout,
      stderr: new MemoryStream(false),
      now: FIXED_NOW,
    })
    writer.event('sync.checked', { changed: false })
    expect(stdout.value.split('\n').filter(Boolean)).toHaveLength(1)
    expect(JSON.parse(stdout.value)).toEqual({
      data: { changed: false },
      kind: 'event',
      name: 'sync.checked',
      schemaVersion: 1,
      timestamp: '2026-09-04T12:00:00.000Z',
    })
  })

  it('recursively redacts credentials, command output, and local paths', () => {
    const stdout = new MemoryStream(false)
    const writer = new OutputWriter({
      mode: 'jsonl',
      stdout,
      stderr: new MemoryStream(false),
      now: FIXED_NOW,
    })
    writer.result('safe', {
      nested: {
        accessToken: 'never-visible',
        stdout: 'raw command result',
        note: 'read C:\\Users\\Ada\\project\\file.txt',
      },
      canary: 'Bearer abcdefghijklmnop',
    })

    expect(stdout.value).not.toContain('never-visible')
    expect(stdout.value).not.toContain('raw command result')
    expect(stdout.value).not.toContain('Users')
    expect(stdout.value).not.toContain('abcdefghijklmnop')
    expect(stdout.value).toContain('[REDACTED]')
    expect(stdout.value).toContain('[LOCAL_PATH]')
  })

  it('keeps public secret metadata readable while redacting secret-shaped values', () => {
    const redacted = redactForOutput({
      secretExposureModes: ['unsupported'],
      secretReferenceIds: ['ocbox:project/reference', 'sk-abcdefghijklmnop'],
    })
    expect(redacted).toEqual({
      secretExposureModes: ['unsupported'],
      secretReferenceIds: ['ocbox:project/reference', REDACTED_VALUE],
    })
  })

  it('prints the API next step on its own line after the message', () => {
    const stderr = new MemoryStream(false)
    const writer = new OutputWriter({ mode: 'human', stdout: new MemoryStream(false), stderr })
    writer.error(
      new OcboxError({
        code: 'PROJECT_NOT_FOUND',
        message: 'Resource was not found',
        requestId: '11111111-1111-4111-8111-111111111111' as never,
        details: { nextStep: 'Run `ocbox project list` to find your project.' },
      }),
    )
    expect(stderr.value).toBe(
      'Resource was not found\nNext: Run `ocbox project list` to find your project.\n',
    )
  })

  it('suppresses progress under redirection and all structured output', () => {
    const redirected = new MemoryStream(false)
    const human = new OutputWriter({
      mode: 'human',
      stdout: new MemoryStream(false),
      stderr: redirected,
    })
    expect(human.progress('working')).toBe(false)
    expect(redirected.value).toBe('')

    const structuredTty = new MemoryStream(true)
    const json = new OutputWriter({
      mode: 'json',
      stdout: new MemoryStream(true),
      stderr: structuredTty,
    })
    expect(json.progress('working')).toBe(false)
    expect(structuredTty.value).toBe('')
  })

  it('honors no-color while retaining TTY progress', () => {
    const stderr = new MemoryStream(true)
    const writer = new OutputWriter({
      mode: 'human',
      stdout: new MemoryStream(true),
      stderr,
      noColor: true,
    })
    expect(writer.progress('working')).toBe(true)
    writer.error(new Error('safe failure'))
    expect(stderr.value).toBe('working\nsafe failure\n')
    expect(stderr.value).not.toContain('\u001B[')
  })

  it('merges verbatimData into the envelope after redaction, keeping host paths literal', () => {
    const stdout = new MemoryStream(false)
    const writer = new OutputWriter({
      mode: 'json',
      stdout,
      stderr: new MemoryStream(false),
      now: FIXED_NOW,
    })

    const returned = writer.result(
      'update.checked',
      { currentVersion: '0.1.0' },
      {
        verbatimData: {
          backupPath: '/home/ada/.ocbox/lib/node_modules/opencloudbox.ocbox-old-42',
          restoreCommand: "mv '/home/ada/x' '/home/ada/y'",
        },
      },
    )

    const parsed = JSON.parse(stdout.value) as Record<string, unknown>
    const data = parsed['data'] as Record<string, unknown>
    // The caller's fields win verbatim, host paths and all; the redacted
    // envelope the method returns does not carry them.
    expect(data['backupPath']).toBe('/home/ada/.ocbox/lib/node_modules/opencloudbox.ocbox-old-42')
    expect(data['restoreCommand']).toBe("mv '/home/ada/x' '/home/ada/y'")
    expect(data['currentVersion']).toBe('0.1.0')
    const returnedData = returned.data as Record<string, unknown>
    expect(returnedData['backupPath']).toBeUndefined()
    // Everything else still takes the redaction pass.
    expect(JSON.stringify((returned as { data: unknown }).data)).not.toContain('/home/ada')
  })

  it('merges verbatimData into events too, for --jsonl', () => {
    const stdout = new MemoryStream(false)
    const writer = new OutputWriter({
      mode: 'jsonl',
      stdout,
      stderr: new MemoryStream(false),
      now: FIXED_NOW,
    })
    writer.event(
      'update.backup',
      {},
      {
        verbatimData: { backupPath: '/home/ada/opencloudbox.ocbox-old-42' },
      },
    )
    const parsed = JSON.parse(stdout.value) as Record<string, unknown>
    expect(parsed['name']).toBe('update.backup')
    expect(parsed['kind']).toBe('event')
    expect((parsed['data'] as Record<string, unknown>)['backupPath']).toBe(
      '/home/ada/opencloudbox.ocbox-old-42',
    )
  })

  it.each(['code', 'requestId', 'message', 'retryable'])(
    'refuses verbatimData that would overwrite the typed error field %s',
    (field) => {
      const stdout = new MemoryStream(false)
      const stderr = new MemoryStream(false)
      const writer = new OutputWriter({
        mode: 'json',
        stdout,
        stderr,
        now: FIXED_NOW,
      })
      const error = new OcboxError({
        code: 'PROJECT_NOT_FOUND',
        message: 'Resource was not found',
        requestId: '11111111-1111-4111-8111-111111111111' as never,
      })
      expect(() => writer.error(error, 'error', { verbatimData: { [field]: 'replaced' } })).toThrow(
        new TypeError(`verbatimData cannot overwrite the reserved envelope field(s): ${field}`),
      )
      // Nothing reached either stream: the refusal happens before the write.
      expect(stdout.value).toBe('')
      expect(stderr.value).toBe('')
    },
  )

  it('flushes queued bytes before resolving, so a pipe reader gets them', async () => {
    // A PassThrough with a one-byte high-water mark reports backpressure for
    // any real chunk: with nobody reading, the data waits inside the stream
    // exactly the way a pipe's queue does. The flush must not resolve until
    // that data is handed on.
    const pipe = new PassThrough({ highWaterMark: 1 })
    const written = pipe.write('result line\n')
    expect(written).toBe(false)
    let flushed = false
    const pending = flushStream(pipe).then(() => {
      flushed = true
    })
    // Give the flush a turn to run: it must still be waiting on the queue.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(flushed).toBe(false)
    const chunks: string[] = []
    for (let chunk = pipe.read(); chunk !== null; chunk = pipe.read()) chunks.push(String(chunk))
    await pending
    expect(flushed).toBe(true)
    expect(chunks.join('')).toBe('result line\n')
  })

  it('resolves at once when the stream has nothing queued', async () => {
    // A TTY or a file writes synchronously and reports an empty queue; a
    // flush there must not wait for a write callback the stream may never
    // call (a test double with only a `write` gets no such callback).
    const stream = {
      writableLength: 0,
      write(chunk: string, _callback: (error?: Error | null) => void): boolean {
        throw new Error(`unexpected write ${JSON.stringify(chunk)}`)
      },
    }
    await expect(flushStream(stream)).resolves.toBeUndefined()
  })

  it('uses the same no-secret/no-local-path policy for telemetry', () => {
    const safe = sanitizeTelemetryPayload({
      path: '/home/ada/project',
      refreshToken: 'never-visible',
      commandOutput: 'raw output',
    })
    const serialized = JSON.stringify(safe)
    expect(serialized).not.toContain('/home/ada')
    expect(serialized).not.toContain('never-visible')
    expect(serialized).not.toContain('raw output')
  })

  it('excludes source and environment metadata from telemetry even without secret-shaped values', () => {
    expect(
      sanitizeTelemetryPayload({
        event: 'session.started',
        success: true,
        durationMilliseconds: 123,
        environmentName: 'customer-production',
        fileName: 'business-plan.txt',
        settings: { FEATURE: 'private-value' },
        message: 'arbitrary command output',
      }),
    ).toEqual({ event: 'session.started', success: true, durationMilliseconds: 123 })
  })
})
