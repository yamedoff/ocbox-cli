/**
 * Characters that make a word unsafe to leave bare in a POSIX shell: anything
 * outside the conservative portable set, which is what a user would type for a
 * plain word. A word made only of these characters needs no quoting.
 */
const SAFE_SHELL_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/

/**
 * A word the shell reads as an environment assignment when it stands where the
 * command name would: `NAME=value` with a valid name. Such a word is quoted in
 * the command position, so the shell tries to execute it instead of assigning
 * it and running the next word.
 */
const SHELL_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

/**
 * Words the shell reads as grammar when they stand where the command name
 * would. Quoted, they are ordinary words, so the shell tries to execute them.
 * Only the alphabetic reserved words matter here: `!`, `{`, `}` and `[[` are
 * outside `SAFE_SHELL_WORD` and are always quoted.
 */
const SHELL_RESERVED_WORDS: ReadonlySet<string> = new Set([
  'case',
  'coproc',
  'do',
  'done',
  'elif',
  'else',
  'esac',
  'fi',
  'for',
  'function',
  'if',
  'in',
  'select',
  'then',
  'time',
  'until',
  'while',
])

/**
 * Quotes one value as a POSIX shell word: single quotes keep every
 * metacharacter literal, and a literal `'` is closed, escaped and reopened
 * (`'\''`). Safe for a command a user copies into any POSIX shell.
 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * Quotes one value as a POSIX shell word only when it needs quoting. A word
 * made only of portable characters (`echo`, `hi`, `--flag`, `a/b.txt`,
 * `KEY=value`) is emitted bare, so a command built from plain arguments reads
 * exactly as the user typed it — `echo hi`, not `'echo' 'hi'`. Anything else
 * (whitespace, quotes, `$`, `;`, `|`, `&`, `*`, `?`, `(`, `)`, `<`, `>`, `\`,
 * `#`, `~`, `!`, a leading `-` is fine, an empty string) is single-quoted.
 *
 * This is the join contract for a shell string built from structured argv: the
 * result, read by a POSIX shell, is the same argv. It is never a second parse
 * of the user's input; the argv is already tokenized.
 */
export function shellQuoteIfNeeded(value: string): string {
  return SAFE_SHELL_WORD.test(value) ? value : shellQuote(value)
}

/**
 * Joins a structured argv into the one command string the hosted route takes.
 * Position zero is the command word, where the shell reads an assignment
 * (`NAME=value`) or a reserved word (`if`, `time`) as grammar rather than as
 * the executable, so such a word is quoted there; every other word uses
 * `shellQuoteIfNeeded`. The result, read by a POSIX shell, is the same argv:
 * `['echo', 'hi']` stays `echo hi` for a deployment allowlist, while
 * `['FOO=bar', 'echo', 'hi']` becomes `'FOO=bar' echo hi` and the shell tries
 * to execute `FOO=bar` instead of assigning it.
 */
export function shellJoinArgv(argv: readonly string[]): string {
  return argv
    .map((word, index) => {
      if (index === 0 && (SHELL_ASSIGNMENT.test(word) || SHELL_RESERVED_WORDS.has(word))) {
        return shellQuote(word)
      }
      return shellQuoteIfNeeded(word)
    })
    .join(' ')
}

/**
 * Quotes one value as a PowerShell single-quoted literal. Everything inside is
 * literal; a `'` is written twice. Single quotes (not double) are what keep
 * `$`, backticks and `"` from being expanded.
 */
export function powershellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}
