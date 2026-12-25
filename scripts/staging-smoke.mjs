/**
 * Uses the installed `ocbox` against the staging service once: create a box, run, edit, run again,
 * bring a file back, pause, stop, delete the box. Needs OCB_STAGING_API_URL and OCB_STAGING_CLI_TOKEN.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** `ocbox(...args)` returns what the command printed and throws when it failed. */
export function journey(ocbox, project) {
  writeFileSync(join(project, 'a.txt'), 'one\n')
  const box = ocbox('create').trim()
  try {
    assert.equal(ocbox('run', 'cat', 'a.txt'), 'one\n')
    writeFileSync(join(project, 'a.txt'), 'two\n')
    assert.equal(ocbox('run', 'cp', 'a.txt', 'b.txt'), '')
    ocbox('pull')
    assert.equal(readFileSync(join(project, 'b.txt'), 'utf8'), 'two\n')
    assert.ok(ocbox('ls').includes(box))
    // The next command brings the box back, with its files.
    for (const how of ['pause', 'stop']) {
      ocbox(how)
      assert.equal(ocbox('run', 'cat', 'a.txt'), 'two\n')
    }
  } finally {
    ocbox('rm', box)
  }
}

function live() {
  const { OCB_STAGING_API_URL: api, OCB_STAGING_CLI_TOKEN: token } = process.env
  if (!api || !token) throw new Error('OCB_STAGING_API_URL and OCB_STAGING_CLI_TOKEN are needed')
  const base = mkdtempSync(join(tmpdir(), 'ocbox-smoke-'))
  const project = join(base, 'ocbox-smoke')
  mkdirSync(join(project, '.git'), { recursive: true })
  const env = {
    ...process.env,
    HOME: base,
    USERPROFILE: base,
    LOCALAPPDATA: base,
    OCBOX_API_URL: api,
    OCBOX_TOKEN: token,
    OCBOX_ON: '',
  }
  try {
    journey((...args) => {
      const { status, stdout, stderr } = spawnSync('ocbox', args, {
        cwd: project,
        encoding: 'utf8',
        env,
        shell: process.platform === 'win32',
        timeout: 180_000,
      })
      if (status !== 0) throw new Error(`ocbox ${args[0]} ended with ${status}: ${stderr}`)
      console.log(`ocbox ${args.join(' ')}: ok`)
      return stdout
    }, project)
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 5 })
  }
}

if (process.argv[2] === '--self-test') void import('./staging-smoke.test.mjs')
else if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) live()
