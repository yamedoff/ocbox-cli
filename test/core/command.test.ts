import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { HELP } from '../../src/verbs/help.js'
import { isVerb } from '../../src/verbs/names.js'

const ocbox = (...args: readonly string[]) =>
  spawnSync(process.execPath, [resolve('dist/index.js'), ...args], { encoding: 'utf8' })

describe('ocbox', () => {
  it('says what it can do', () => {
    expect(ocbox()).toMatchObject({ status: 0, stdout: HELP })
    expect(ocbox('--help')).toMatchObject({ status: 0, stdout: HELP })
    const named = [...HELP.matchAll(/^ {2}([a-z]+) +[A-Z]/gmu)].map(([, verb]) => verb)
    expect(named).toHaveLength(14)
    expect(named.every(isVerb)).toBe(true)
  })

  it('refuses a command it does not have', () => {
    const { status, stdout, stderr } = ocbox('exec', 'true')
    expect({ status, stdout }).toEqual({ status: 2, stdout: '' })
    expect(stderr).toContain('there is no command `exec`')
  })
})
