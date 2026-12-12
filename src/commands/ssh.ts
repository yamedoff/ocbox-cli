import type { ChildProcess } from 'node:child_process'
import { constants as osConstants } from 'node:os'
import { Args } from '@oclif/core'
import { z } from 'zod'
import { spawnSsh } from '../agent-remote/ssh.js'
import type { OcboxApiClient } from '../api/client/index.js'
import type { SessionSshAccess } from '../api/generated/client.js'
import { newRequestId } from '../auth/errors.js'
import { OcboxCommand, runtimeFlags } from '../cli/base-command.js'
import type { RuntimeFlags } from '../cli/runtime.js'
import { OcboxError, type OcboxErrorCode } from '../errors/index.js'
import { parseHostedResponse } from '../hosted/response.js'
import { resolveHostedSessionRef } from '../hosted/session-ref.js'
import { createMetadataClient } from '../metadata/client.js'

const SessionSshAccessSchema: z.ZodType<SessionSshAccess> = z.strictObject({
  host: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65_535),
  user: z.string().min(1).max(128),
  token: z.string().min(1).max(16_384),
  expiresAt: z.iso.datetime({ offset: true }),
})

export interface SshSession {
  readonly sessionId: string
  readonly access: SessionSshAccess
}

export interface ResolveSshSessionOptions {
  readonly signal?: AbortSignal | undefined
  readonly client?: OcboxApiClient | undefined
  readonly resolveSessionId?: typeof resolveHostedSessionRef | undefined
}

function sshError(code: OcboxErrorCode, message: string): OcboxError {
  return new OcboxError({ code, message, requestId: newRequestId() })
}

/**
 * Resolves the caller's box and mints one fresh SSH grant for it. Later hosted
 * agent commands share this boundary; the credential never enters output or disk.
 */
export async function resolveSshSession(
  flags: RuntimeFlags,
  box: string | undefined,
  options: ResolveSshSessionOptions = {},
): Promise<SshSession> {
  const sessionId = await (options.resolveSessionId ?? resolveHostedSessionRef)(
    flags,
    box,
    options.signal,
  )
  const api = options.client ?? createMetadataClient(flags)
  let response: Awaited<ReturnType<OcboxApiClient['generated']['createSshAccess']>>
  try {
    response = await api.generated.createSshAccess({
      path: { sessionId },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  } catch (error) {
    if (error instanceof OcboxError) throw error
    throw sshError(
      options.signal?.aborted === true ? 'OPERATION_CANCELLED' : 'INTERNAL',
      options.signal?.aborted === true
        ? 'Hosted SSH access request cancelled'
        : 'Hosted SSH access request failed',
    )
  }
  const { resource } = parseHostedResponse(
    api,
    'session.ssh_access',
    response,
    [200],
    SessionSshAccessSchema,
    'SSH access',
  )
  return { sessionId, access: resource }
}

/** Remote tokens after the literal delimiter; undefined selects an interactive shell. */
export function sshRemoteArguments(argv: readonly string[]): readonly string[] | undefined {
  const delimiter = argv.indexOf('--')
  return delimiter === -1 ? undefined : argv.slice(delimiter + 1)
}

function exitCodeForSignal(signal: NodeJS.Signals | null): number {
  if (signal === null) return 1
  return Math.min(255, 128 + (osConstants.signals[signal] ?? 1))
}

/** Runs one system SSH client with the caller's terminal and returns its status. */
export async function executeSshSession(
  session: SshSession,
  remoteArgv: readonly string[] | undefined,
  spawnProcess: typeof spawnSsh = spawnSsh,
): Promise<number> {
  let child: ChildProcess
  try {
    child = spawnProcess(
      `${session.access.user}#${session.access.token}@${session.access.host}`,
      remoteArgv,
      {
        allocateTty: remoteArgv === undefined,
        port: session.access.port,
        sensitiveUsername: true,
        stdio: 'inherit',
      },
    )
  } catch {
    throw sshError('INTERNAL', 'System SSH could not be started')
  }
  return new Promise<number>((resolve, reject) => {
    child.once('error', () => reject(sshError('INTERNAL', 'System SSH failed unexpectedly')))
    child.once('close', (code, signal) => {
      resolve(code === null ? exitCodeForSignal(signal) : code)
    })
  })
}

export default class Ssh extends OcboxCommand {
  static override description =
    'Open an interactive shell on your OpenCloudBox box; tokens after -- run one remote command as argv, without a local shell'
  static override usage = 'ssh [box] [flags] [-- <command> [args...]]'
  static override strict = false
  static override args = {
    box: Args.string({
      required: false,
      ignoreStdin: true,
      description:
        'Hosted ses_/bnd_ box ID, local Session/Sandbox ID, or the selected box when omitted',
    }),
  }
  static override flags = runtimeFlags

  async run(): Promise<void> {
    const parsed = await this.parse(Ssh)
    const { flags } = parsed
    const interrupt = this.abortOnInterrupt()
    try {
      const remoteArgv = sshRemoteArguments(this.argv)
      const preRemoteTokens =
        remoteArgv === undefined || remoteArgv.length === 0
          ? parsed.raw
          : parsed.raw.slice(0, -remoteArgv.length)
      const positional = preRemoteTokens
        .filter((token) => token.type === 'arg')
        .map((token) => token.input)
      if (parsed.nonExistentFlags.length > 0) {
        throw sshError('CONFIG_INVALID', 'Unknown SSH option; run `ocbox ssh --help` for usage')
      }
      if (positional.length > 1) {
        throw sshError('CONFIG_INVALID', 'Expected at most one box before the -- command delimiter')
      }
      if (remoteArgv?.length === 0) {
        throw sshError(
          'CONFIG_INVALID',
          'A remote command is required after --; omit -- for an interactive shell',
        )
      }
      const session = await resolveSshSession(flags, positional[0], {
        signal: interrupt.signal,
      })
      // OpenSSH now owns terminal interrupts. A parent SIGINT listener would
      // keep Node alive and prevent the usual foreground-process semantics.
      interrupt.dispose()
      process.exitCode = await executeSshSession(session, remoteArgv)
    } catch (error) {
      this.writerFor(flags).error(error)
      process.exitCode = 1
    } finally {
      interrupt.dispose()
    }
  }
}
