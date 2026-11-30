import { describe, expect, it } from 'vitest'
import { ExecutionResultSchema, ExecutionSchema } from '../../src/hosted/execution.js'
import { collectExecutionEvents, toExecResult } from '../../src/providers/ocbox/executions.js'
import {
  HostedExecutionResultSchema,
  HostedExecutionSchema,
} from '../../src/providers/ocbox/wire.js'
import { jsonResponse, seededApi } from './doubles.js'

// The Execution and ExecutionResult shapes the server documents (openapi.yaml,
// `Execution`, `CommandResult`, `InfrastructureResult`, `CancelledResult`). A shape the
// CLI cannot read stops a command with exit 125 instead of its own exit code (OCB-K5).

const AT = '2026-09-12T10:00:00.000Z'
const SAFE_ERROR = { code: 'SERVICE_UNAVAILABLE', message: 'Execution failed before a result' }
const ENCODING = { stdout: 'utf-8', stderr: 'utf-8' } as const

function execution(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    command: 'sleep 30',
    createdAt: AT,
    exitCode: null,
    failure: null,
    failureKind: null,
    id: 'exec_hosted_1',
    outputBytes: 0,
    outputLimitBytes: 1048576,
    sandboxId: 'sbx_hosted_1',
    sessionId: 'sess_hosted_1',
    state: 'completed',
    truncated: false,
    updatedAt: AT,
    ...overrides,
  }
}

const EXECUTIONS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ['pending', execution({ state: 'pending' })],
  ['running', execution({ state: 'running' })],
  [
    'running while an unresolved launch holds the workspace',
    execution({ state: 'running', hold: SAFE_ERROR }),
  ],
  ['completed with exit 0', execution({ state: 'completed', exitCode: 0 })],
  ['completed with a failing command', execution({ exitCode: 3, failureKind: 'command' })],
  [
    'failed with a failing command',
    execution({ state: 'failed', exitCode: 2, failureKind: 'command' }),
  ],
  [
    'failed by its own timeout (exit 124)',
    execution({ state: 'failed', exitCode: 124, failureKind: 'timeout' }),
  ],
  ['completed by its own timeout (exit 124)', execution({ exitCode: 124, failureKind: 'timeout' })],
  [
    'timeout with a stored failure',
    execution({ state: 'failed', exitCode: 124, failureKind: 'timeout', failure: SAFE_ERROR }),
  ],
  [
    'failed by infrastructure',
    execution({ state: 'failed', failureKind: 'infrastructure', failure: SAFE_ERROR }),
  ],
  ['failed with no kind recorded', execution({ state: 'failed' })],
  ['cancelled', execution({ state: 'cancelled' })],
]

const RESULTS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  [
    'command',
    {
      kind: 'command',
      exitCode: 124,
      stdout: '',
      stderr: '',
      truncated: false,
      outputBytes: 0,
      outputLimitBytes: 1048576,
      encoding: ENCODING,
    },
  ],
  ['infrastructure', { kind: 'infrastructure', error: SAFE_ERROR }],
  ['cancelled with no output', { kind: 'cancelled' }],
  [
    'cancelled with the output so far',
    {
      kind: 'cancelled',
      stdout: 'partial',
      stderr: '',
      truncated: false,
      outputBytes: 7,
      outputLimitBytes: 1048576,
      encoding: ENCODING,
    },
  ],
]

describe('documented Execution representations', () => {
  it.each(EXECUTIONS)('reads an execution that is %s', (_name, body) => {
    expect(HostedExecutionSchema.safeParse(body).success).toBe(true)
    expect(ExecutionSchema.safeParse(body).success).toBe(true)
  })

  it('still refuses a failure kind the server does not document', () => {
    const body = execution({ state: 'failed', failureKind: 'oom' })
    expect(HostedExecutionSchema.safeParse(body).success).toBe(false)
    expect(ExecutionSchema.safeParse(body).success).toBe(false)
  })

  it.each(RESULTS)('reads a %s result', (_name, body) => {
    expect(HostedExecutionResultSchema.safeParse(body).success).toBe(true)
    expect(ExecutionResultSchema.safeParse(body).success).toBe(true)
  })

  it('still refuses a result kind the server does not document', () => {
    expect(HostedExecutionResultSchema.safeParse({ kind: 'timeout' }).success).toBe(false)
    expect(ExecutionResultSchema.safeParse({ kind: 'timeout' }).success).toBe(false)
  })
})

describe('a timed-out hosted command', () => {
  async function collect(state: Record<string, unknown>, result: Record<string, unknown>) {
    const { api } = await seededApi((input) => {
      const url = String(input)
      if (url.includes('/events'))
        return Promise.resolve(jsonResponse({ data: [], nextCursor: null }))
      if (url.includes('/result')) return Promise.resolve(jsonResponse(result))
      return Promise.resolve(jsonResponse(state))
    })
    return await collectExecutionEvents(api, 'exec_hosted_1', { sleep: () => Promise.resolve() })
  }

  it('keeps exit 124 when the server reports failureKind timeout', async () => {
    const collected = await collect(
      execution({ state: 'failed', exitCode: 124, failureKind: 'timeout' }),
      {
        kind: 'command',
        exitCode: 124,
        stdout: '',
        stderr: '',
        truncated: false,
        outputBytes: 0,
        outputLimitBytes: 1048576,
        encoding: ENCODING,
      },
    )
    const result = toExecResult(collected.result, { completedAt: AT, startedAt: AT })
    expect(result.exitCode).toBe(124)
    expect(result.cancelled).toBe(false)
  })

  it.each(EXECUTIONS.filter(([, body]) => !['pending', 'running'].includes(String(body['state']))))(
    'finishes with an execution that is %s',
    async (_name, body) => {
      const result =
        body['state'] === 'failed' &&
        body['failureKind'] !== 'command' &&
        body['failureKind'] !== 'timeout'
          ? { kind: 'infrastructure', error: SAFE_ERROR }
          : body['state'] === 'cancelled'
            ? { kind: 'cancelled' }
            : {
                kind: 'command',
                exitCode: Number(body['exitCode'] ?? 0),
                stdout: '',
                stderr: '',
                truncated: false,
                outputBytes: 0,
                outputLimitBytes: 1048576,
                encoding: ENCODING,
              }
      const collected = await collect(body, result)
      expect(collected.result.kind).toBe(result.kind)
    },
  )
})
