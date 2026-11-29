import { toRequestId } from '../api/client/errors.js'
import { OcboxError } from '../errors/index.js'

/**
 * A hosted feature the CLI knows the shape of but the hosted service does not serve yet.
 * The service answers these routes with a bare not-found (previews on today's boxes, billing
 * usage and wallet are outside the hosted route allowlist), which read as a missing box or
 * project. The commands are hidden from help and refuse locally with this plain cause instead.
 */
export function hostedFeatureUnavailable(feature: string): never {
  throw new OcboxError({
    code: 'CAPABILITY_UNSUPPORTED',
    message: `${feature} is not available on the hosted service yet. Nothing was sent.`,
    requestId: toRequestId(null),
  })
}
