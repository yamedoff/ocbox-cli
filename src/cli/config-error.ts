import { randomUUID } from 'node:crypto'
import { type ConfigDiagnostic, ConfigValidationError } from '../config/diagnostics.js'
import { RequestIdSchema } from '../domain/ids.js'
import { OcboxError } from '../errors/index.js'
import { redactForOutput } from '../security/redaction.js'

/**
 * The one next step for a workspace file that fails validation. `init` only
 * writes the starter file when none exists, so the remedy is to fix the file
 * it already has; the starter is offered for a file that was emptied or
 * hand-edited beyond repair.
 */
export const CONFIG_REMEDY =
  'Fix the reported fields in opencloudbox.toml, then rerun the command; `ocbox init` writes a starter file if you need one.'

/**
 * The public message cap. A file with many mistakes must not exceed it, and
 * the remedy has to fit inside the message so the human writer prints it once
 * rather than adding it again as a separate `Next:` line.
 */
const MAX_MESSAGE_LENGTH = 1_000
/** One diagnostic longer than this is truncated; none may dominate the budget. */
const MAX_DIAGNOSTIC_LENGTH = 240
/** Room taken by diagnostics, leaving the remedy inside the message. */
const DIAGNOSTIC_BUDGET = 700

function safeDiagnosticText(diagnostic: ConfigDiagnostic): string {
  // `parseProjectConfig` already keeps host paths out of the path it builds,
  // but a schema message can echo a pattern whose leading `/` the output
  // classifier reads as a rooted path (a regex such as `/^[a-z]+$/`). When a
  // redaction changes the text, the detail is not safely printable, so name
  // the field and its code instead of showing `pattern[LOCAL_PATH]`.
  const redacted = redactForOutput(diagnostic.message)
  const text =
    typeof redacted === 'string' && redacted === diagnostic.message
      ? diagnostic.message
      : `The value at ${diagnostic.path} is not accepted (${diagnostic.code})`
  return text.length <= MAX_DIAGNOSTIC_LENGTH
    ? text
    : `${text.slice(0, MAX_DIAGNOSTIC_LENGTH - 3)}...`
}

/** The leading diagnostics that fit, plus a count for the ones that did not. */
function summarize(diagnostics: readonly ConfigDiagnostic[]): string {
  const parts: string[] = []
  let used = 0
  let index = 0
  for (; index < diagnostics.length; index += 1) {
    const text = safeDiagnosticText(diagnostics[index] as ConfigDiagnostic)
    const next = used === 0 ? text.length : used + 2 + text.length
    if (parts.length > 0 && next > DIAGNOSTIC_BUDGET) break
    parts.push(text)
    used = next
  }
  const remaining = diagnostics.length - index
  if (remaining > 0) parts.push(`and ${remaining} more`)
  return parts.join('; ')
}

/**
 * Maps the CLI-local configuration failure (`ConfigValidationError`) to the
 * public `CONFIG_INVALID` error the rest of the command boundary speaks, so
 * `--json`/`--jsonl` carry `code`, `requestId`, `retryable` and the next step
 * instead of a raw `{name, message}` pair, `exec` names the reason instead of
 * a blank infrastructure failure, and the human writer prints one `Next:`.
 *
 * A configuration file that is gone by the time it is read is the same typed
 * answer: the command was reading it because the workspace expects it, and
 * the fixed sentence names the remedy. Every other error is returned
 * unchanged, so auth, transport and permission failures keep their own
 * diagnosis. A summary the typed-error schema
 * still refuses (a diagnostic echoing credential-shaped text) falls back to
 * the generic sentence instead of letting the constructor throw over the
 * user's original file problem.
 */
export function toConfigError(error: unknown): unknown {
  if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    return new OcboxError({
      code: 'CONFIG_INVALID',
      message: 'Workspace configuration was not found; run ocbox init',
      requestId: RequestIdSchema.parse(randomUUID()),
      details: {
        nextStep: 'Restore the workspace configuration with ocbox init, then rerun the command.',
      },
    })
  }
  if (!(error instanceof ConfigValidationError)) return error
  const requestId = RequestIdSchema.parse(randomUUID())
  const details = { nextStep: CONFIG_REMEDY }
  const summary = summarize(error.diagnostics)
  const message =
    summary.length === 0
      ? `Workspace configuration is invalid. ${CONFIG_REMEDY}`
      : `Workspace configuration is invalid: ${summary}. ${CONFIG_REMEDY}`
  if (message.length <= MAX_MESSAGE_LENGTH) {
    try {
      return new OcboxError({ code: 'CONFIG_INVALID', message, requestId, details })
    } catch {
      // The summary carried material the public error refuses; answer with the
      // generic sentence instead of failing on the user's behalf.
    }
  }
  return new OcboxError({
    code: 'CONFIG_INVALID',
    message: `Workspace configuration is invalid. ${CONFIG_REMEDY}`,
    requestId,
    details,
  })
}
