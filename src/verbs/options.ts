/** A mistake in how the command was written. */
export class UsageError extends Error {
  override readonly name = 'UsageError'
}

export interface Parsed {
  readonly values: Readonly<Record<string, string>>
  readonly switches: ReadonlySet<string>
  readonly rest: readonly string[]
}

/**
 * Reads options up to the first other word, so everything after it belongs to the command being
 * run and needs no `--` in front (PowerShell swallows a bare one).
 */
export function parseOptions(
  args: readonly string[],
  names: {
    readonly values?: readonly string[]
    readonly switches?: readonly string[]
    /** `rest`: an option we do not know is where the words for another program begin. */
    readonly others?: 'rest'
  },
): Parsed {
  const values: Record<string, string> = {}
  const switches = new Set<string>()
  let at = 0
  for (; at < args.length; at += 1) {
    const arg = args[at] ?? ''
    if (arg === '--') {
      at += 1
      break
    }
    if (!arg.startsWith('-') || arg === '-') break
    const equals = arg.indexOf('=')
    const name = (equals === -1 ? arg : arg.slice(0, equals)).replace(/^--?/u, '')
    if (names.values?.includes(name) === true) {
      if (equals === -1) at += 1
      const value = equals === -1 ? args[at] : arg.slice(equals + 1)
      if (value === undefined || value === '') throw new UsageError(`--${name} needs a value`)
      values[name] = value
    } else if (names.switches?.includes(name) === true && equals === -1) switches.add(name)
    else if (names.others === 'rest') break
    else throw new UsageError(`Unknown option ${arg}`)
  }
  return { values, switches, rest: args.slice(at) }
}
