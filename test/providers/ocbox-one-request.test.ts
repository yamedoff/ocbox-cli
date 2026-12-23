import { describe, expect, it } from 'vitest'
import {
  START_PATIENCE_MILLISECONDS,
  startOrFollow,
} from '../../src/providers/ocbox/hosted-execution.js'
import { OcboxSandboxProvider } from '../../src/providers/ocbox/provider.js'
import {
  HOSTED_PROJECT,
  HOSTED_SANDBOX,
  HOSTED_SESSION,
  hostedSessionFixture,
  jsonResponse,
  LOCAL_IDS,
  operationContext,
  seededApi,
  testSpec,
} from './doubles.js'

const EXECUTION = 'exec_one_request_1'
const STARTED_AT = '2026-12-23T10:00:00.000Z'
const ENDED_AT = '2026-12-23T10:00:01.000Z'
const BASE = 'a'.repeat(64)

const commandResult = (over: Record<string, unknown> = {}) => ({
  exitCode: 0,
  kind: 'command',
  outputBytes: 2,
  outputLimitBytes: 65_536,
  stderr: '',
  stdout: 'hi',
  truncated: false,
  encoding: { stdout: 'utf-8', stderr: 'utf-8' },
  ...over,
})
const executionBody = (over: Record<string, unknown> = {}) => ({
  command: 'echo hi',
  createdAt: STARTED_AT,
  exitCode: null,
  failure: null,
  failureKind: null,
  id: EXECUTION,
  outputBytes: 0,
  outputLimitBytes: 65_536,
  sandboxId: HOSTED_SANDBOX,
  sessionId: HOSTED_SESSION,
  state: 'running',
  truncated: false,
  updatedAt: ENDED_AT,
  ...over,
})
const finished = (result: Record<string, unknown> = commandResult()) =>
  executionBody({ state: 'completed', exitCode: result['exitCode'], result })

/** Runs one command against a service whose start answers `start`, and lists what was asked. */
async function run(
  start: (body: Record<string, unknown>) => { body: unknown; status?: number },
  files?: readonly Record<string, unknown>[],
) {
  const asked: string[] = []
  const starts: { body: Record<string, unknown>; key: string | null }[] = []
  const { api } = await seededApi(async (input, init) => {
    const request = new Request(input as string | URL | Request, init as RequestInit)
    const path = new URL(request.url).pathname
    if (path.endsWith(`/sessions/${HOSTED_SESSION}`)) return jsonResponse(hostedSessionFixture({}))
    asked.push(`${request.method} ${path.split('/').at(-1)}`)
    if (path.endsWith('/executions')) {
      const body = (await request.json()) as Record<string, unknown>
      starts.push({ body, key: request.headers.get('idempotency-key') })
      const answer = start(body)
      return jsonResponse(await answer.body, answer.status ?? 202)
    }
    if (path.endsWith('/events'))
      return jsonResponse({
        data: [
          { at: STARTED_AT, kind: 'started', message: '', sequence: 0, stream: null },
          { at: STARTED_AT, kind: 'stderr', message: 'first', sequence: 1, stream: 'stderr' },
          { at: STARTED_AT, kind: 'stdout', message: 'second', sequence: 2, stream: 'stdout' },
          { at: ENDED_AT, kind: 'completed', message: '', sequence: 3, stream: null },
        ],
        nextCursor: null,
      })
    return jsonResponse(commandResult({ stdout: 'second', stderr: 'first' }))
  })
  const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
  provider.seedForTests({
    hostedSandboxId: HOSTED_SANDBOX,
    hostedSessionId: HOSTED_SESSION,
    localId: LOCAL_IDS.sandbox,
    localProjectId: LOCAL_IDS.project,
    localSessionId: LOCAL_IDS.session,
    spec: testSpec() as never,
  })
  const outcome = (async () => {
    const handle = await provider.exec.execute(
      operationContext() as never,
      {
        command: { argv: ['echo', 'hi'], mode: 'argv' },
        environment: {},
        sandboxId: LOCAL_IDS.sandbox,
        timeoutMilliseconds: null,
        workingDirectory: null,
        ...(files === undefined ? {} : { files }),
      } as never,
    )
    const output: string[] = []
    const types: string[] = []
    for await (const event of handle.events) {
      types.push(event.type)
      if (event.type === 'stdout' || event.type === 'stderr')
        output.push(`${event.type}:${Buffer.from(event.data).toString('utf8')}`)
    }
    return { handle, output, types, result: await handle.result }
  })()
  return { asked, starts, outcome }
}

describe('a command that ends inside the wait', () => {
  it('is one request, with its output, exit code and hosted ID', async () => {
    const { asked, starts, outcome } = await run(() => ({
      body: finished(commandResult({ exitCode: 3 })),
    }))
    const { handle, output, types, result } = await outcome
    expect(asked).toEqual(['POST executions'])
    expect(starts[0]?.body).toEqual({ command: 'echo hi', wait: true })
    expect(output).toEqual(['stdout:hi'])
    expect(types).toEqual(['started', 'stdout', 'completed'])
    expect(result.exitCode).toBe(3)
    expect(handle.providerExecutionId).toBe(EXECUTION)
  })

  it.each([
    ['wrote to both streams', commandResult({ stderr: 'first', stdout: 'second' })],
    ['had its output cut', commandResult({ truncated: true })],
    [
      'wrote bytes that are not UTF-8',
      commandResult({ encoding: { stdout: 'utf-8-lossy', stderr: 'utf-8' } }),
    ],
  ])('is read from its events when it %s', async (_reason, result) => {
    const { asked, outcome } = await run(() => ({ body: finished(result) }))
    expect((await outcome).output).toEqual(['stderr:first', 'stdout:second'])
    expect(asked).toEqual(['POST executions', 'GET events', 'GET result'])
  })

  it('is read from its events when the service sends no result', async () => {
    const { asked, outcome } = await run(() => ({ body: executionBody({ state: 'completed' }) }))
    await outcome
    expect(asked).toEqual(['POST executions', 'GET events', 'GET result'])
  })
})

describe('a command that outlasts the wait', () => {
  const later = <T>(milliseconds: number, value: T) =>
    new Promise<T>((resolve) => setTimeout(() => resolve(value), milliseconds))

  it('is asked for again without the wait, and the first answer is used', async () => {
    const waits: boolean[] = []
    const answer = await startOrFollow((wait) => {
      waits.push(wait)
      return later(wait ? 200 : 1, wait ? 'ended' : 'running')
    }, 10)
    expect(answer).toBe('running')
    expect(waits).toEqual([true, false])
  })

  it('is asked for once when the end comes in time', async () => {
    const waits: boolean[] = []
    expect(
      await startOrFollow((wait) => {
        waits.push(wait)
        return later(1, 'ended')
      }, 200),
    ).toBe('ended')
    expect(waits).toEqual([true])
  })

  it('survives one lost request and reports the first failure when both are lost', async () => {
    const lose = (which: readonly boolean[]) => (wait: boolean) =>
      later(wait ? 30 : 5, wait).then((value) => {
        if (which.includes(value)) throw new Error(value ? 'waiting lost' : 'repeat lost')
        return value
      })
    expect(await startOrFollow(lose([false]), 10)).toBe(true)
    expect(await startOrFollow(lose([true]), 10)).toBe(false)
    await expect(startOrFollow(lose([true, false]), 10)).rejects.toThrow('waiting lost')
  })

  it('repeats under the same key, so it can never start a second command', async () => {
    const slow = START_PATIENCE_MILLISECONDS + 500
    const { starts, outcome } = await run((body) => ({
      body: body['wait'] === true ? later(slow, finished()) : executionBody(),
    }))
    await outcome
    expect(starts.map(({ body }) => body['wait'])).toEqual([true, undefined])
    expect(starts[0]?.key).toBeTruthy()
    expect(starts[1]?.key).toBe(starts[0]?.key)
  })
})

describe('files sent with a command', () => {
  const files = [{ path: 'src/a.ts', content: Buffer.from('new'), mode: 420, base: BASE }]

  it('travel in the same request', async () => {
    const { asked, starts, outcome } = await run(() => ({ body: finished() }), files)
    await outcome
    expect(asked).toEqual(['POST executions'])
    expect(starts[0]?.body['files']).toEqual([
      { path: 'src/a.ts', content: 'bmV3', encoding: 'base64', mode: 420, base: BASE },
    ])
  })

  it('stop the start when the box refuses them', async () => {
    const stderr = 'ocb: the command did not run: box_edited: ["src/a.ts"]\n'
    const { outcome } = await run(
      () => ({ body: finished(commandResult({ exitCode: 97, stdout: '', stderr })) }),
      files,
    )
    await expect(outcome).rejects.toMatchObject({
      code: 'SYNC_CONFLICT',
      providerCode: 'COMMAND_FILES_REFUSED',
      message: expect.stringContaining('box_edited'),
    })
  })

  it('stop the start when the service does not know them', async () => {
    const { outcome } = await run(
      () => ({
        status: 422,
        body: { error: { code: 'VALIDATION_ERROR', message: 'unexpected property files' } },
      }),
      files,
    )
    await expect(outcome).rejects.toMatchObject({ providerCode: 'COMMAND_FILES_REFUSED' })
  })

  it("leave a program's own exit 97 alone", async () => {
    const { outcome } = await run(
      () => ({ body: finished(commandResult({ exitCode: 97, stdout: '', stderr: 'mine\n' })) }),
      files,
    )
    expect((await outcome).result.exitCode).toBe(97)
  })
})
