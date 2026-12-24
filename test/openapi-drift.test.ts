import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const folder = mkdtempSync(join(tmpdir(), 'ocbox-drift-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

const check = (...args: string[]) =>
  spawnSync(process.execPath, ['scripts/check-openapi-drift.mjs', ...args], { encoding: 'utf8' })

/** Another repository runs this file by its name, with these exit codes. */
describe('the check that both copies of the contract are the same', () => {
  const contract = readFileSync('openapi/openapi.yaml', 'utf8')
  const copy = join(folder, 'copy.yaml')

  it('passes on the same bytes', () => {
    writeFileSync(copy, contract)
    expect(check('--canonical', copy).status).toBe(0)
  })

  it('names the first line that differs', () => {
    writeFileSync(copy, contract.replace('\npaths:', '\nroutes:'))
    const { status, stderr } = check('--canonical', copy)
    expect(status).toBe(1)
    expect(stderr).toContain('here:  paths:')
    expect(stderr).toContain('there: routes:')
  })

  it('says so when there is nothing to compare with', () => {
    expect(check('--canonical', join(folder, 'missing.yaml')).status).toBe(2)
    expect(check().status).toBe(2)
  })
})
