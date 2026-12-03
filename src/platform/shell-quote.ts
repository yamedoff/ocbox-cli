/**
 * Quotes one value as a POSIX shell word: single quotes keep every
 * metacharacter literal, and a literal `'` is closed, escaped and reopened
 * (`'\''`). Safe for a command a user copies into any POSIX shell.
 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * Quotes one value as a PowerShell single-quoted literal. Everything inside is
 * literal; a `'` is written twice. Single quotes (not double) are what keep
 * `$`, backticks and `"` from being expanded.
 */
export function powershellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}
