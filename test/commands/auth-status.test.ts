import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authStatusLine } from '../../src/auth/views.js'
import AuthStatus from '../../src/commands/auth/status.js'

const originalExitCode = process.exitCode
const originalEnvironment = { ...process.env }
const roots: string[] = []
let root: string
let stdoutSpy: ReturnType<typeof vi.spyOn>
let stderrSpy: ReturnType<typeof vi.spyOn>

function output(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
}

beforeEach(async () => {
  process.exitCode = 0
  root = await mkdtemp(join(tmpdir(), 'ocbox-auth-status-'))
  roots.push(root)
  // Keep the developer's credential store out of this command's view.
  process.env['HOME'] = join(root, 'home')
  process.env['XDG_CONFIG_HOME'] = join(root, 'config')
  process.env['XDG_STATE_HOME'] = join(root, 'state-home')
  process.env['APPDATA'] = join(root, 'appdata')
  process.env['LOCALAPPDATA'] = join(root, 'localappdata')
  process.env['USERPROFILE'] = join(root, 'userprofile')
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
})

afterEach(async () => {
  stdoutSpy.mockRestore()
  stderrSpy.mockRestore()
  process.exitCode = originalExitCode
  for (const name of Object.keys(process.env)) {
    if (!(name in originalEnvironment)) delete process.env[name]
  }
  Object.assign(process.env, originalEnvironment)
  await Promise.all(
    roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe('auth status command', () => {
  it('exits 1 when not logged in and names the sign-in command', async () => {
    await AuthStatus.run(['--state-dir', join(root, 'state')], { root: process.cwd() })

    expect(process.exitCode).toBe(1)
    // The state line keeps its exact wording (the CI tarball check matches it),
    // and a dead-end command adds the next step every other one names on its
    // own `Next:` line.
    expect(output(stdoutSpy)).toBe('Not logged in\nNext: Run `ocbox auth login` to sign in.\n')
    expect(output(stderrSpy)).toBe('')
  })

  it('keeps the structured shape and adds no field', async () => {
    await AuthStatus.run(['--state-dir', join(root, 'state'), '--json'], {
      root: process.cwd(),
    })

    expect(process.exitCode).toBe(1)
    const envelope = JSON.parse(output(stdoutSpy)) as {
      kind: string
      name: string
      data: Record<string, unknown>
    }
    expect(envelope.kind).toBe('result')
    expect(envelope.name).toBe('auth.status')
    // `nextStep` is help text for humans; the stored facts stay the answer.
    // `accessTokenExpiresAt` is a timestamp, not a token: the field-path
    // redaction reads the field's own name, so a signed-out `null` stays
    // `null` instead of being masked by a substring match on "token".
    expect(envelope.data).toEqual({
      accessTokenExpiresAt: null,
      expired: false,
      expiresAt: null,
      issuer: null,
      loggedIn: false,
      scopes: [],
    })
    expect(output(stderrSpy)).toBe('')
  })
})

describe('the signed-out human line', () => {
  const signedOut = {
    accessTokenExpiresAt: null,
    expired: false,
    expiresAt: null,
    issuer: null,
    loggedIn: false,
    scopes: [],
  }

  it('appends the sign-in step to every signed-out variant', () => {
    const next = '\nNext: Run `ocbox auth login` to sign in.'
    expect(authStatusLine(signedOut)).toBe(`Not logged in${next}`)
    expect(authStatusLine({ ...signedOut, expired: true })).toBe(
      `Not logged in (stored credential has expired)${next}`,
    )
    expect(authStatusLine({ ...signedOut, reasonCode: 'cli_auth_refresh_missing' })).toBe(
      `Not logged in (Reason cli_auth_refresh_missing)${next}`,
    )
  })

  it('leaves the signed-in line alone', () => {
    expect(
      authStatusLine({
        ...signedOut,
        issuer: 'https://api.example.test',
        loggedIn: true,
        expiresAt: '2026-12-02T15:34:56.000Z',
        scopes: ['product:read'],
      }),
    ).toBe(
      'Logged in issuer=https://api.example.test scopes=product:read expires=2026-12-02T15:34:56.000Z',
    )
  })
})
