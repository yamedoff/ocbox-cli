/**
 * Installs the packed program the way a user does, in a folder of its own, and starts every
 * command from there. A file missing from the package shows here and nowhere else.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const folder = mkdtempSync(join(tmpdir(), 'ocbox-installed-'))
const project = join(folder, 'project')
mkdirSync(join(project, '.git'), { recursive: true })
const windows = process.platform === 'win32'

function start(program, args, input) {
  const { status, stdout, stderr } = spawnSync(program, args, {
    cwd: project,
    encoding: 'utf8',
    env: { ...process.env, HOME: folder, USERPROFILE: folder, LOCALAPPDATA: folder, OCBOX_ON: '' },
    input,
    shell: windows && program === 'npm',
    timeout: 60_000,
  })
  return { status, stdout, stderr }
}

try {
  const packed = spawnSync('npm', ['pack', '--pack-destination', `"${folder}"`], { shell: true })
  assert.equal(packed.status, 0, String(packed.stderr))
  const tarball = readdirSync(folder).find((name) => name.endsWith('.tgz'))
  const installed = start('npm', [
    'install',
    '--offline',
    '--prefix',
    folder,
    join(folder, tarball),
  ])
  assert.equal(installed.status, 0, installed.stderr)
  assert.deepEqual(
    readdirSync(join(folder, 'node_modules')).filter((name) => !name.startsWith('.')),
    ['opencloudbox'],
    'the package brings nothing else with it',
  )

  const entry = join(folder, 'node_modules', 'opencloudbox', 'dist', 'index.js')
  const ocbox = (args, input) => start(process.execPath, [entry, ...args], input)
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
  assert.match(ocbox(['--version']).stdout, new RegExp(`^opencloudbox/${version} `, 'u'))
  const { stdout: help } = ocbox(['--help'])
  const verbs = [...help.matchAll(/^ {2}([a-z]+) +[A-Z]/gmu)].map(([, verb]) => verb)
  assert.equal(verbs.length, 12)
  for (const verb of verbs) {
    const { status, stdout } = ocbox([verb, '--help'])
    assert.equal(status, 0, verb)
    assert.match(stdout, new RegExp(`^Usage: ocbox ${verb}`, 'mu'))
  }
  assert.equal(ocbox(['no-such-command']).status, 2)
  assert.match(ocbox(['run', 'true']).stderr, /Say where to run/u)
  assert.match(ocbox(['ls']).stderr, /not signed in/u)
  const hello = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'a', version: '1' },
    },
  }
  assert.match(ocbox(['mcp'], `${JSON.stringify(hello)}\n`).stdout, /"name":"ocbox"/u)
  console.log(`The installed program starts, with all ${verbs.length} commands`)
} finally {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
}
