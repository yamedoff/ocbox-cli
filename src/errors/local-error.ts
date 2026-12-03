import { OcboxError } from './ocbox-error.js'

/**
 * An `OcboxError` the CLI raised on its own, before it sent anything that
 * could have reached the hosted service. Such an error can never be the
 * service's answer about a resource, so a recovery path that treats a server
 * refusal as proof of absence must ignore it. The public wire shape is
 * unchanged: `toJSON()` prints exactly the wrapped error's fields.
 *
 * Deliberately outside the public contract barrel: this is an internal marker,
 * not a value consumers of `ocbox/contracts` should see.
 */
export class LocalOcboxError extends OcboxError {
  constructor(error: OcboxError) {
    super({
      code: error.code,
      message: error.message,
      requestId: error.requestId,
      ...(error.providerCode === undefined ? {} : { providerCode: error.providerCode }),
      ...(error.details === undefined ? {} : { details: error.details }),
    })
    this.name = 'LocalOcboxError'
  }
}

/** True when the CLI raised `error` itself, before the request could reach the service. */
export function isLocalOcboxError(error: unknown): error is LocalOcboxError {
  return error instanceof LocalOcboxError
}
