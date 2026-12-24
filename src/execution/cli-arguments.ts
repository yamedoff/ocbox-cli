import { posix } from 'node:path'
import { newRequestId } from '../auth/errors.js'
import {
  type ExecCommand,
  ExecCommandSchema,
  type ExecEnvironment,
  ExecEnvironmentSchema,
  type SessionId,
  SessionIdSchema,
} from '../contracts.js'
import { OcboxError } from '../errors/index.js'
import { INVALID_SESSION_ID_MESSAGE } from '../errors/messages.js'
import {
  findSensitiveMaterial,
  isProviderCredentialEnvironmentName,
} from '../security/redaction.js'

export type ExecutionOutputMode = 'human' | 'json' | 'jsonl'

export interface ParsedExecArguments {
  readonly command: ExecCommand
  readonly sessionId: SessionId | null
  readonly workingDirectory: string | null
  readonly timeoutMilliseconds: number | null
  readonly environment: ExecEnvironment
  readonly outputMode: ExecutionOutputMode
  /** Present when `--sync` asked for local edits to be in the box before the command runs. */
  readonly sync?: true
  /** Human diagnostics for flags that still work but are deprecated. */
  readonly deprecationWarnings: readonly string[]
}

export class ExecArgumentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExecArgumentError'
  }
}

function takeValue(input: readonly string[], index: number, flag: string): string {
  const value = input[index + 1]
  if (value === undefined) throw new ExecArgumentError(`${flag} requires a value`)
  return value
}

/**
 * oclif's flag grammar accepts both `--flag VALUE` and `--flag=VALUE`; the exec
 * grammar must accept the same forms. Returns the inline value when present.
 */
function splitInlineValue(token: string): { name: string; inline: string | null } | null {
  if (!token.startsWith('--')) return null
  const separator = token.indexOf('=')
  if (separator === -1) return { name: token, inline: null }
  return { name: token.slice(0, separator), inline: token.slice(separator + 1) }
}

function takeOptionValue(
  input: readonly string[],
  index: number,
  flag: string,
  inline: string | null,
): string {
  if (inline !== null) return inline
  return takeValue(input, index, flag)
}

function parseBooleanOutputMode(inline: string | null, flag: string): boolean {
  if (inline === null) return true
  if (inline === 'true') return true
  if (inline === 'false') return false
  throw new ExecArgumentError(`${flag} expects true or false`)
}

function parseWorkingDirectory(value: string): string {
  if (!posix.isAbsolute(value) || value.includes('\\') || posix.normalize(value) !== value) {
    throw new ExecArgumentError('--cwd must be a normalized absolute sandbox path')
  }
  if (value.includes('\0') || Buffer.byteLength(value, 'utf8') > 4_096) {
    throw new ExecArgumentError('--cwd is invalid')
  }
  return value
}

function parseTimeout(value: string): number {
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new ExecArgumentError('--timeout must be a positive integer in milliseconds')
  }
  const milliseconds = Number(value)
  if (!Number.isSafeInteger(milliseconds) || milliseconds > 2_147_483_647) {
    throw new ExecArgumentError('--timeout is outside the supported range')
  }
  return milliseconds
}

/** `--timeout-seconds` is the MCP/API unit; the internal millisecond value maps back to whole seconds at the provider boundary. */
function parseTimeoutSeconds(value: string): number {
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new ExecArgumentError('--timeout-seconds must be a positive integer in seconds')
  }
  const seconds = Number(value)
  if (!Number.isSafeInteger(seconds) || seconds > Math.floor(2_147_483_647 / 1000)) {
    throw new ExecArgumentError('--timeout-seconds is outside the supported range')
  }
  return seconds * 1000
}

function addEnvironment(environment: Record<string, string>, assignment: string): void {
  const separator = assignment.indexOf('=')
  if (separator < 1) throw new ExecArgumentError('--env requires NAME=VALUE')
  const name = assignment.slice(0, separator)
  const value = assignment.slice(separator + 1)
  const parsed = ExecEnvironmentSchema.safeParse({ ...environment, [name]: value })
  if (!parsed.success) throw new ExecArgumentError('--env contains an invalid name or value')
  if (
    isProviderCredentialEnvironmentName(name) ||
    findSensitiveMaterial(value).some((finding) => finding.kind === 'credential-value')
  ) {
    throw new ExecArgumentError('--env accepts non-secret settings only')
  }
  environment[name] = value
}

/** Parses the strict `ocbox exec` grammar without ever joining argv into a command string. */
export function parseExecArguments(input: readonly string[]): ParsedExecArguments {
  let sessionId: SessionId | null = null
  let workingDirectory: string | null = null
  let timeoutMilliseconds: number | null = null
  let timeoutUnit: 'milliseconds' | 'seconds' | null = null
  let outputMode: ExecutionOutputMode = 'human'
  let sync = false
  let shell: string | undefined
  let argv: readonly string[] | undefined
  const environment: Record<string, string> = {}
  const deprecationWarnings: string[] = []

  for (let index = 0; index < input.length; index++) {
    const item = input[index] ?? ''
    if (item === '--') {
      argv = input.slice(index + 1)
      break
    }
    const inlineForm = splitInlineValue(item)
    const name = inlineForm?.name ?? item
    const inline = inlineForm?.inline ?? null
    if (name === '--session') {
      const value = takeOptionValue(input, index, name, inline)
      const parsed = SessionIdSchema.safeParse(value)
      if (!parsed.success)
        throw new OcboxError({
          code: 'INVALID_SPEC',
          message: INVALID_SESSION_ID_MESSAGE,
          requestId: newRequestId(),
        })
      sessionId = parsed.data
      if (inline === null) index++
    } else if (name === '--cwd') {
      workingDirectory = parseWorkingDirectory(takeOptionValue(input, index, name, inline))
      if (inline === null) index++
    } else if (name === '--timeout') {
      if (timeoutUnit === 'seconds')
        throw new ExecArgumentError('--timeout and --timeout-seconds are mutually exclusive')
      timeoutUnit = 'milliseconds'
      deprecationWarnings.push('--timeout is deprecated; use --timeout-seconds (seconds) instead')
      timeoutMilliseconds = parseTimeout(takeOptionValue(input, index, name, inline))
      if (inline === null) index++
    } else if (name === '--timeout-seconds') {
      if (timeoutUnit === 'milliseconds')
        throw new ExecArgumentError('--timeout and --timeout-seconds are mutually exclusive')
      timeoutUnit = 'seconds'
      timeoutMilliseconds = parseTimeoutSeconds(takeOptionValue(input, index, name, inline))
      if (inline === null) index++
    } else if (name === '--env') {
      addEnvironment(environment, takeOptionValue(input, index, name, inline))
      if (inline === null) index++
    } else if (name === '--shell') {
      shell = takeOptionValue(input, index, name, inline)
      if (inline === null) index++
    } else if (name === '--sync') {
      sync = parseBooleanOutputMode(inline, name)
    } else if (item === '--json' || item === '--jsonl') {
      const requested = item.slice(2) as ExecutionOutputMode
      if (outputMode !== 'human')
        throw new ExecArgumentError('--json and --jsonl are mutually exclusive')
      outputMode = requested
    } else {
      if (name === '--json' || name === '--jsonl') {
        const requested = (name === '--json' ? 'json' : 'jsonl') as ExecutionOutputMode
        if (parseBooleanOutputMode(inline, name)) {
          if (outputMode !== 'human')
            throw new ExecArgumentError('--json and --jsonl are mutually exclusive')
          outputMode = requested
        }
      } else {
        throw new ExecArgumentError(
          'Unknown exec option; use -- before the executable and its arguments',
        )
      }
    }
  }

  if (shell !== undefined && argv !== undefined) {
    throw new ExecArgumentError('--shell and structured argv are mutually exclusive')
  }
  const command = ExecCommandSchema.safeParse(
    shell === undefined ? { mode: 'argv', argv: argv ?? [] } : { mode: 'shell', shell },
  )
  if (!command.success) {
    throw new ExecArgumentError('Use `ocbox exec -- ARGV...` or `ocbox exec --shell COMMAND`')
  }
  return {
    command: command.data,
    sessionId,
    workingDirectory,
    timeoutMilliseconds,
    environment: ExecEnvironmentSchema.parse(environment),
    outputMode,
    ...(sync ? { sync: true as const } : {}),
    deprecationWarnings,
  }
}
