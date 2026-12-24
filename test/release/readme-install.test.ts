import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  INSTALL_POWERSHELL_URL,
  INSTALL_SCRIPT_URL,
  RELEASE_DOWNLOAD_URL_PREFIX,
  releaseTarballName,
} from './assets.js'

const read = (name: string): string => readFileSync(name, 'utf8')
const { version, engines } = JSON.parse(read('package.json')) as {
  version: string
  engines: { node: string }
}

describe('the README', () => {
  const readme = read('README.md')

  it('installs from where the release files are', () => {
    expect(readme).toContain(`curl -fsSL ${INSTALL_SCRIPT_URL} | sh`)
    expect(readme).toContain(`irm ${INSTALL_POWERSHELL_URL} | iex`)
    expect(readme).toContain(
      `npm install -g ${RELEASE_DOWNLOAD_URL_PREFIX}/v${version}/${releaseTarballName(version)}`,
    )
    expect(readme).toContain(`Node.js ${engines.node.replace('>=', '')} or newer`)
  })

  it('names only commands that exist', async () => {
    const { isVerb } = await import('../../src/verbs/names.js')
    const named = [...readme.matchAll(/(?:^|`|"|-- )ocbox ([a-z]+)/gmu)].map(([, verb]) => verb)
    expect(named.length).toBeGreaterThan(15)
    expect(named.filter((verb) => !isVerb(verb))).toEqual([])
  })
})
