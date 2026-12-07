import type { OcboxApiClient } from '../api/client/client.js'
import { createMetadataClient } from '../metadata/client.js'
import { identityFromMe, type AuthIdentity } from './identity-contract.js'
import type { AuthCommandFlags } from './runtime.js'

export * from './identity-contract.js'

/** Reads the identity of the presented bearer token through the bound client. */
export async function readAuthIdentity(
  api: OcboxApiClient,
  signal?: AbortSignal,
): Promise<AuthIdentity> {
  const result = await api.getMe(signal)
  const body = api.assertSuccess('getMe', result, [200]).body
  return identityFromMe(body)
}

/** Builds the bound client for the configured hosted API and reads `/v1/me`. */
export function readHostedIdentity(
  flags: AuthCommandFlags,
  environment: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<AuthIdentity> {
  return readAuthIdentity(createMetadataClient(flags, environment), signal)
}
