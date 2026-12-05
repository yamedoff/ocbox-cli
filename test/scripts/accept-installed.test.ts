import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { HostedExecutionResultSchema } from '../../src/providers/ocbox/wire.js'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

/**
 * `scripts/accept-installed.mjs` is the installed-CLI beta-acceptance harness:
 * `node scripts/accept-installed.mjs --self-test` is a Track 1 requirement in
 * `docs/beta-acceptance.md`, and the same journey runs against the installed CLI
 * on each OS. Its mock service must answer the shapes the CLI's strict wire
 * schemas accept, or a whole journey leg fails on a fixture rather than on the
 * product under test. These checks pin the two places that drifted from the
 * source; both were discovered by running the self-test, which failed with
 * `exec-cat` exiting 125 and then `cancel_execution`.
 */
describe('installed acceptance harness fixtures', () => {
  it('answers a completed exec with the required command-result encoding', async () => {
    const script = await readFile(join(repoRoot, 'scripts', 'accept-installed.mjs'), 'utf8')
    // Pull the mock's command-result object out of its source and validate the
    // exact literal against the schema the CLI validates the real answer with.
    const match =
      /if \(action === 'result'\)[\s\S]*?kind: 'command',([\s\S]*?)\n\s*\},\n\s*\)/.exec(script)
    expect(match, 'the mock has no command-result branch').not.toBeNull()
    const body = match?.[1] ?? ''
    const field = (name: string): string | undefined =>
      new RegExp(`${name}: (.+)`).exec(body)?.[1]?.replace(/,\s*$/, '')

    expect(body).toContain('stdout: record.stdout')
    const encoding = field('encoding')
    expect(encoding, 'the mock command result has no encoding').toBeDefined()
    expect(encoding).toBe("{ stdout: 'utf-8', stderr: 'utf-8' }")

    // The same literal, as data, is what the schema the CLI applies requires.
    const result = {
      kind: 'command',
      exitCode: 0,
      stdout: 'fixture\n',
      stderr: '',
      truncated: false,
      outputBytes: 0,
      outputLimitBytes: 1024,
      encoding: { stdout: 'utf-8', stderr: 'utf-8' },
    } as const
    expect(HostedExecutionResultSchema.safeParse(result).success).toBe(true)
    // Omit the field (not set it to `undefined`) so the schema reports it as
    // missing, which is the failure the harness produced before this fixture
    // carried it.
    const withoutEncoding = Object.fromEntries(
      Object.entries(result).filter(([name]) => name !== 'encoding'),
    )
    const rejected = HostedExecutionResultSchema.safeParse(withoutEncoding)
    expect(rejected.success).toBe(false)
    expect(rejected.error?.issues.some((issue) => issue.path[0] === 'encoding')).toBe(true)
  })

  it('cancels by the hosted execution ID exec printed', async () => {
    const script = await readFile(join(repoRoot, 'scripts', 'accept-installed.mjs'), 'utf8')
    // `exec` prints the hosted execution ID (resolved from the provider's
    // mapping), while `cancel` with no argument reports the CLI-local one. A
    // bare `cancel` therefore reports an ID that can never equal the one the
    // harness recorded. Passing the recorded ID keeps the assertion meaningful
    // and exercises the same hosted run.
    expect(script).toContain("structured(\n        ['cancel', identity.executionId],")
    expect(script).not.toContain("structured(['cancel'], 'execution.cancelled'")
  })
})
