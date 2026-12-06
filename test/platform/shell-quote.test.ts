import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { shellJoinArgv, shellQuote, shellQuoteIfNeeded } from '../../src/platform/shell-quote.js'

/**
 * The join contract for a shell string built from structured argv (Mega Fix
 * 1C-2, finding #23). The hosted create route takes one command string, so a
 * structured `ocbox exec -- ARGV` is joined into one. The join must be the
 * inverse of a POSIX shell's word split: read back by `sh -c`, it yields the
 * same argv, and a plain word is emitted bare so a deployment allowlist that
 * names `echo hi` matches.
 */

/**
 * Reads a command string back the way a POSIX shell would, as argv. It handles
 * the two forms the join emits: a bare word, and a single-quoted run where a
 * literal `'` is written as `'\''` (close, escaped quote, reopen).
 */
function shellSplit(command: string): string[] {
  const words: string[] = []
  let current = ''
  let inWord = false
  let index = 0
  while (index < command.length) {
    const character = command[index] ?? ''
    if (character === "'") {
      inWord = true
      index += 1
      while (index < command.length && command[index] !== "'") {
        current += command[index]
        index += 1
      }
      // Close the quote. The join writes a literal `'` as `'\''`: a backslash
      // and an escaped quote between two quoted runs.
      if (command[index + 1] === '\\' && command[index + 2] === "'") {
        current += "'"
        index += 3
      } else {
        index += 1
      }
      continue
    }
    if (character === ' ' || character === '\t' || character === '\n') {
      if (inWord) {
        words.push(current)
        current = ''
        inWord = false
      }
      index += 1
      continue
    }
    current += character
    inWord = true
    index += 1
  }
  if (inWord) words.push(current)
  return words
}

describe('shellQuoteIfNeeded leaves plain words bare', () => {
  it.each([
    'echo',
    'hi',
    'npm',
    'test',
    '--flag',
    '--timeout=300',
    'a/b.txt',
    'KEY=value',
    'user@host',
    'a+b',
    '100%',
    'x,y',
    'a:b',
    'a.b',
    'a_b-c',
  ])('emits %s without quotes', (word) => {
    expect(shellQuoteIfNeeded(word)).toBe(word)
  })

  it.each([
    '',
    'two words',
    "it's",
    '$HOME',
    '$(command)',
    '`tick`',
    'a;b',
    'a|b',
    'a&b',
    '*',
    '?',
    '(x)',
    '<x>',
    'a\\b',
    '#hash',
    '~user',
    'a!b',
    '日本語🙂',
    'line\nbreak',
  ])('quotes %j so a shell reads one word', (word) => {
    const quoted = shellQuoteIfNeeded(word)
    expect(quoted).not.toBe(word)
    expect(shellSplit(quoted)).toEqual([word])
  })
})

describe('the joined command reads back as the same argv', () => {
  const cases: readonly (readonly string[])[] = [
    ['echo', 'hi'],
    ['npm', 'test'],
    ['node', '-e', 'process.exit(7)'],
    ['printf', '%s\\n', 'two words'],
    ['sh', '-c', 'echo $HOME && ls -la'],
    ['echo', ''],
    ['echo', '日本語🙂', '$HOME', '$(command)', '&|;<>()'],
    ['git', 'commit', '-m', "it's a message"],
    ['--leading-dash', '--another'],
    ['a\nb', 'c\td'],
  ]

  it.each(cases.map((argv) => [argv] as const))('round-trips %j', (argv) => {
    const command = argv.map(shellQuoteIfNeeded).join(' ')
    expect(shellSplit(command)).toEqual([...argv])
  })

  it('joins a plain command the way a deployment allowlist spells it', () => {
    // The hosted command policy compares the command string byte for byte
    // against literals like `echo hi`; quoting every word broke that match.
    expect(['echo', 'hi'].map(shellQuoteIfNeeded).join(' ')).toBe('echo hi')
    expect(['sleep', '10;', 'echo', 'done'].map(shellQuoteIfNeeded).join(' ')).toBe(
      "sleep '10;' echo done",
    )
  })
})

describe('shellJoinArgv keeps position zero an executable word', () => {
  it('quotes an assignment-shaped command word so the shell does not assign it', () => {
    // Bare, `FOO=bar echo hi` is an assignment followed by `echo hi`: the
    // intended executable never runs. Quoted, the shell tries to execute it.
    expect(shellJoinArgv(['FOO=bar', 'echo', 'hi'])).toBe("'FOO=bar' echo hi")
    expect(shellJoinArgv(['OCBOX_PROBE=assigned', 'printf', 'unexpected-execution'])).toBe(
      "'OCBOX_PROBE=assigned' printf unexpected-execution",
    )
  })

  it('quotes a reserved word in the command position', () => {
    for (const word of [
      'if',
      'then',
      'else',
      'fi',
      'for',
      'while',
      'until',
      'do',
      'done',
      'case',
      'esac',
      'in',
      'function',
      'select',
      'coproc',
      'time',
      'elif',
    ]) {
      expect(shellJoinArgv([word, 'echo', 'hi'])).toBe(`'${word}' echo hi`)
    }
  })

  it('leaves a reserved word or assignment in an ordinary argument position bare', () => {
    expect(shellJoinArgv(['echo', 'if', 'FOO=bar'])).toBe('echo if FOO=bar')
    expect(shellJoinArgv(['env', 'FOO=bar', 'echo'])).toBe('env FOO=bar echo')
  })

  it('keeps the allowlist spelling for a plain command', () => {
    expect(shellJoinArgv(['echo', 'hi'])).toBe('echo hi')
    expect(shellJoinArgv(['sleep', '10;', 'echo', 'done'])).toBe("sleep '10;' echo done")
  })
})

/**
 * The real shell is the oracle for the command position: a word the shell
 * reads as grammar or as an assignment never reaches `exec`, so the joined
 * command must make the shell try to execute it and fail with "not found"
 * (127) rather than run the next word. POSIX hosts only; Windows has no
 * `/bin/sh`.
 */
describe.runIf(process.platform !== 'win32')(
  'the real /bin/sh reads position zero as a word',
  () => {
    const run = (argv: readonly string[]): { status: number; stdout: string } => {
      try {
        const stdout = execFileSync('/bin/sh', ['-c', shellJoinArgv(argv)], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 5_000,
        })
        return { status: 0, stdout }
      } catch (error) {
        const failure = error as { status?: number; stdout?: string }
        return { status: failure.status ?? -1, stdout: failure.stdout ?? '' }
      }
    }

    it('does not run the next word when position zero is an assignment', () => {
      // Bare, this prints `unexpected-execution`; quoted, the shell reports the
      // missing executable and prints nothing.
      const result = run(['OCBOX_PROBE=assigned', 'printf', 'unexpected-execution'])
      expect(result.status).toBe(127)
      expect(result.stdout).not.toContain('unexpected-execution')
    })

    it('does not treat a reserved word as grammar', () => {
      for (const word of ['if', 'then', 'for', 'while', 'do', 'done', 'case', 'esac']) {
        const result = run([word, 'echo', 'hi'])
        expect(result.status).toBe(127)
        expect(result.stdout).not.toContain('hi')
      }
    })

    it('still runs a plain command and keeps ordinary arguments intact', () => {
      expect(run(['echo', 'hi'])).toEqual({ status: 0, stdout: 'hi\n' })
      expect(run(['printf', '%s\\n', 'two words'])).toEqual({ status: 0, stdout: 'two words\n' })
      expect(run(['echo', ''])).toEqual({ status: 0, stdout: '\n' })
    })
  },
)

describe('shellQuote keeps its unconditional single-quote contract', () => {
  it('quotes even a plain word, for callers that need one literal token', () => {
    expect(shellQuote('echo')).toBe("'echo'")
    expect(shellQuote("it's")).toBe("'it'\\''s'")
  })
})
