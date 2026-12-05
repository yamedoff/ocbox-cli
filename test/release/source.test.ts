import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { requestedReleaseVersion } from '../../src/release/release.js'
import {
  CHECKSUM_FILE_NAME,
  INSTALL_POWERSHELL_URL,
  INSTALL_SCRIPT_URL,
  LATEST_RELEASE_API_URL,
  RELEASE_BASE_URL,
  RELEASE_TARBALL_PREFIX,
  releaseTarballName,
  REPOSITORY_URL,
} from '../../src/release/source.js'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

describe('release source of truth', () => {
  it('names the tarball exactly as pack-release does', () => {
    expect(releaseTarballName('0.2.0')).toBe('ocbox-0.2.0.tgz')
  })

  it('strips the v the install scripts also strip from OCBOX_VERSION', () => {
    expect(requestedReleaseVersion({ OCBOX_VERSION: 'v0.2.0' })).toBe('0.2.0')
    expect(requestedReleaseVersion({})).toBeUndefined()
  })

  it('keeps the install scripts on the same release URL, API, and checksum name', async () => {
    const shell = await readFile(join(repoRoot, 'install.sh'), 'utf8')
    const powerShell = await readFile(join(repoRoot, 'install.ps1'), 'utf8')

    expect(shell).toContain(`DEFAULT_RELEASE_BASE="${RELEASE_BASE_URL}"`)
    expect(shell).toContain(`LATEST_RELEASE_API="${LATEST_RELEASE_API_URL}"`)
    expect(shell).toContain(`"${CHECKSUM_FILE_NAME}"`)
    expect(powerShell).toContain(`$DefaultReleaseBase = '${RELEASE_BASE_URL}'`)
    expect(powerShell).toContain(`$LatestReleaseApi = '${LATEST_RELEASE_API_URL}'`)
    expect(powerShell).toContain(`'${CHECKSUM_FILE_NAME}'`)
  })

  it('gives the refusal exactly the install commands the README prints', async () => {
    const readme = await readFile(join(repoRoot, 'README.md'), 'utf8')
    const update = await readFile(join(repoRoot, 'src', 'commands', 'update.ts'), 'utf8')
    expect(readme).toContain(`curl -fsSL ${INSTALL_SCRIPT_URL} | sh`)
    expect(readme).toContain(`irm ${INSTALL_POWERSHELL_URL} | iex`)
    // The refusal's next step builds the Unix command from this module's URL,
    // not a copy that can drift.
    expect(update).toContain('${INSTALL_SCRIPT_URL}')
    expect(update).toContain("from '../release/source.js'")
    expect(RELEASE_BASE_URL.startsWith(`${REPOSITORY_URL}/releases/`)).toBe(true)
    expect(LATEST_RELEASE_API_URL.startsWith(`${REPOSITORY_URL}/releases/`)).toBe(false)
  })

  it('keeps the install scripts and pack-release on the same tarball prefix', async () => {
    const shell = await readFile(join(repoRoot, 'install.sh'), 'utf8')
    const powerShell = await readFile(join(repoRoot, 'install.ps1'), 'utf8')
    const pack = await readFile(join(repoRoot, 'scripts', 'pack-release.mjs'), 'utf8')

    expect(shell).toContain(`${RELEASE_TARBALL_PREFIX}*.tgz`)
    expect(shell).toContain(`tarball_name="${RELEASE_TARBALL_PREFIX}\${version}.tgz"`)
    expect(powerShell).toContain(`-Filter '${RELEASE_TARBALL_PREFIX}*.tgz'`)
    expect(powerShell).toContain(`$tarballName = "${RELEASE_TARBALL_PREFIX}$version.tgz"`)
    expect(pack).toContain(`const name = \`${RELEASE_TARBALL_PREFIX}\${pkg.version}.tgz\``)
  })
})
