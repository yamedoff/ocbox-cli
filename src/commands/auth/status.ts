import { readHostedIdentity } from '../../auth/identity.js'
import { createAuthSessionService } from '../../auth/runtime.js'
import { authStatusLine } from '../../auth/views.js'
import { OcboxCommand, runtimeFlags } from '../../cli/base-command.js'
import { Flags } from '@oclif/core'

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
      // expiry when the server names one (`actor.expiresAt`); otherwise the
      // expiry derived locally from `expires_in` stands.
      if (flags.verify !== true) return status
      try {
        const identity = await readHostedIdentity(flags)
        if (identity.expiresAt !== null) status = { ...status, expiresAt: identity.expiresAt }
      } catch {
        /* Keep the stored facts when the identity endpoint is unavailable. */
      }
      return status
    })
  }
}
