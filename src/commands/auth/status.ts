import { OcboxError } from '../../errors/index.js'
import { readHostedIdentity } from '../../auth/identity.js'
import { createAuthSessionService } from '../../auth/runtime.js'
import { authStatusLine } from '../../auth/views.js'
import { OcboxCommand, runtimeFlags } from '../../cli/base-command.js'
import { Flags } from '@oclif/core'

/**
 * The transport codes that mean "the check never reached an answer": offline,
 * timed out, or cancelled. They prove nothing about the token, so `--verify`
 * keeps the locally stored facts. Every other failure — a 401 refusal, an
 * unreadable body — is a fact about the session and is reported as an error.
 */
export function isIdentityCheckUnavailable(error: unknown): boolean {
  return (
    error instanceof OcboxError &&
    (error.code === 'PROVIDER_UNAVAILABLE' ||
      error.code === 'PROVIDER_TIMEOUT' ||
      error.code === 'OPERATION_CANCELLED')
  )
}

export default class AuthStatus extends OcboxCommand {
  static override description =
    'Report hosted login, expiry and scope facts without exposing secret values'
  static override flags = {
    ...runtimeFlags,
    verify: Flags.boolean({
      description:
        'Ask the hosted API whether the stored credential is still accepted (one network call)',
    }),
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(AuthStatus)
    const session = createAuthSessionService({ endpoints: null, flags })
    await this.emitResult(flags, 'auth.status', authStatusLine, async () => {
      let status = await session.status()
      if (!status.loggedIn) {
        process.exitCode = 1
        return status
      }
      // Local facts are the default: no request, so `auth status` costs one
      // state read. `--verify` makes the token's own identity the authority for
      // expiry when the server names one (`actor.expiresAt`, an ISO-8601
      // instant); otherwise the expiry derived locally from `expires_in` stands.
      if (flags.verify !== true) return status
      try {
        const identity = await readHostedIdentity(flags)
        if (identity.expiresAt !== null) status = { ...status, expiresAt: identity.expiresAt }
        return status
      } catch (error) {
        // A refusal or an unreadable body contradicts the stored facts, so the
        // command reports it instead of printing an expiry the server has just
        // rejected. Only a check that never reached an answer keeps them.
        if (!isIdentityCheckUnavailable(error)) throw error
        return status
      }
    })
  }
}
