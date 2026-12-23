import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createOcboxApiClient } from '../../api/client/index.js'
import { AuthBindingError, newRequestId } from '../../auth/errors.js'
import { AuthMetadataStore } from '../../auth/metadata.js'
import {
  createCredentialStore,
  createHostedTokenManager,
  resolveAuthEndpoints,
  resolveAuthStateDirectory,
} from '../../auth/runtime.js'
import { createSessionGate } from '../../auth/session-gate.js'
import { OcboxError } from '../../errors/index.js'
import { FileOperationCheckpointStore } from './checkpoints.js'
import { OcboxSandboxProvider } from './provider.js'
import type { HostedRequestedSpec } from './requested-spec.js'
import type { HostedSessionCache } from './session-cache.js'

/**
 * Builds the hosted provider from the protected T3/T15 credential path.
 * Bearer material is read and rotated only through the credential store
 * behind the cross-process refresh gate; nothing here accepts a static
 * token, a URL-embedded secret, or a caller-supplied credential.
 */
export function createOcboxProvider(options: {
  stateDirectory: string
  environment?: NodeJS.ProcessEnv
  apiUrl?: string | undefined
  projectId?: string | undefined
  requestedSpec?: HostedRequestedSpec | undefined
  sessionCache?: HostedSessionCache | undefined
}): OcboxSandboxProvider {
  const environment = options.environment ?? process.env
  const hostedProjectId = options.projectId ?? environment['OCBOX_PROJECT_ID']
  if (!hostedProjectId?.trim())
    throw new OcboxError({
      code: 'CONFIG_INVALID',
      message: 'No hosted project selected; run ocbox init or pass --project',
      requestId: newRequestId(),
    })
  const protocol = resolveAuthEndpoints({ 'api-url': options.apiUrl }, environment)
  const stateDirectory = resolveAuthStateDirectory({ stateDirectory: options.stateDirectory })
  const credentialStore = createCredentialStore(environment)
  const tokens = createHostedTokenManager({
    credentialStore,
    endpoints: protocol,
    stateDirectory,
  })
  const metadataStore = new AuthMetadataStore(join(stateDirectory, 'auth.json'))
  const authGate = createSessionGate(stateDirectory)
  let pinnedScope: string | undefined
  const readScope = async () => {
    const metadata = await metadataStore.loadInsideGate()
    if (metadata === null || metadata.issuer !== protocol.issuer) throw new AuthBindingError()
    // The mapping scope is the account boundary, not the credential generation.
    // It hashes only the facts that name the account and the hosted project:
    // the issuer, the credential identity, the verified account subject and the
    // project. `updatedAt` and `expiresAt` are volatile — every token refresh
    // (including the one `ocbox auth status` performs on an expired access
    // token) rewrites them — so hashing them would move a running box's mapping
    // to a new scope on the next command and strand it.
    //
    // The credential identity alone cannot name an account: production always
    // uses the fixed `hosted-oauth|ocbox|default` slot, so every user of this
    // machine shares it. The per-user discriminator is the `/v1/me` subject the
    // login records in `auth.json`; without it two accounts would share one
    // mapping scope. A login that could not confirm its subject is refused
    // here, exactly as the account-directory resolver refuses it, rather than
    // silently sharing another account's boxes.
    if (metadata.subject === undefined) {
      throw new AuthBindingError(
        undefined,
        'The stored login does not name its account; run `ocbox auth login` again',
      )
    }
    const scope = createHash('sha256')
      .update(
        JSON.stringify([protocol.issuer, metadata.identity, metadata.subject, hostedProjectId]),
      )
      .digest('hex')
    if (pinnedScope !== undefined && scope !== pinnedScope) {
      throw new AuthBindingError(
        undefined,
        'The hosted login changed during this operation; rerun the command',
      )
    }
    pinnedScope = scope
    return scope
  }
  const api = createOcboxApiClient({
    protocol,
    tokens,
    // Protect the scope check and synchronous dispatch from login/logout;
    // response waits are outside the gate. Credential refresh precedes it.
    fetch: async (input, init) => {
      const { pending } = await authGate(async () => {
        await readScope()
        const pending = fetch(input, init)
        void pending.catch(() => undefined) // Observe rejection during gate release.
        return { pending }
      }, init?.signal ?? undefined)
      return pending
    },
  })
  // The CLI lifecycle path is restartable: persist a checkpoint per hosted
  // Operation under the resolved state directory and explicitly claim
  // durability so a restarted process resumes instead of re-polling.
  return new OcboxSandboxProvider({
    api,
    mappingScope: async () => {
      await tokens.getValidCredential()
      return authGate(readScope)
    },
    checkpointDurability: 'durable',
    checkpointStore: new FileOperationCheckpointStore(stateDirectory),
    hostedProjectId,
    requestedSpec: options.requestedSpec,
    ...(options.sessionCache === undefined ? {} : { sessionCache: options.sessionCache }),
  })
}
