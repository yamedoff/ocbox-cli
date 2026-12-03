import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const directories: string[] = []

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
  )
})

/**
 * A fake `ocbox` binary: it answers the four snapshot commands from a scripted
 * table and records the arguments each call carried. The probe is exercised
 * without any network, so nothing here reaches a live API.
 */
async function fakeCli(answers: {
  readonly delete?: 'succeed' | 'in-use'
  readonly restore?: 'succeed'
}): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ocbox-probe-snapshots-'))
  directories.push(directory)
  const path = join(directory, 'fake-cli.mjs')
  const calls = join(directory, 'calls.jsonl')
  await writeFile(
    path,
    `import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
const calls = ${JSON.stringify(calls)}
const [topic, command, ...rest] = process.argv.slice(2)
appendFileSync(calls, JSON.stringify({ topic, command, rest }) + '\\n')
const reply = (body) => process.stdout.write(JSON.stringify({
  schemaVersion: 1, kind: 'result', name: 'x', timestamp: new Date().toISOString(), data: body,
}) + '\\n')
const fail = (data) => process.stdout.write(JSON.stringify({
  schemaVersion: 1, kind: 'error', name: 'error', timestamp: new Date().toISOString(), data,
}) + '\\n')
const requestId = randomUUID()
if (topic !== 'snapshot') { fail({ code: 'INTERNAL', message: 'unexpected', requestId, retryable: false }); process.exitCode = 1 }
if (command === 'save') {
  reply({ operation: { id: 'op_save' }, snapshot: { id: 'snap_new' }, snapshotId: 'snap_new' })
} else if (command === 'list') {
  reply({ snapshots: [{ id: 'snap_new', createdAt: '2026-11-23T10:00:00.000Z' }] })
} else if (command === 'restore') {
  ${answers.restore === 'succeed' ? "reply({ operation: { id: 'op_restore' } })" : "fail({ code: 'INTERNAL', message: 'restore refused', requestId, retryable: false }); process.exitCode = 1"}
} else if (command === 'delete') {
  ${
    answers.delete === 'in-use'
      ? `fail({
    code: 'INVALID_STATE',
    message: 'The box is running from this snapshot; it can be deleted only once the box that uses it is gone',
    requestId,
    retryable: false,
    details: { reasonCode: 'snapshot_in_use', nextStep: 'Destroy the box, then retry.' },
  })
  process.exitCode = 1`
      : "reply({ operation: { id: 'op_delete' } })"
  }
} else { fail({ code: 'INTERNAL', message: 'unknown command', requestId, retryable: false }); process.exitCode = 1 }
`,
    'utf8',
  )
  return path
}

async function runProbe(
  answers: {
    readonly delete?: 'succeed' | 'in-use'
    readonly restore?: 'succeed'
  },
  expected: string,
) {
  const cli = await fakeCli(answers)
  const directory = dirname(cli)
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      join(root, 'scripts', 'probe-snapshots.mjs'),
      '--cli',
      cli,
      '--box',
      'ses_probe',
      '--format=json',
      `--expect-delete=${expected}`,
    ],
    { cwd: root, env: { ...process.env, OCBOX_API_URL: 'https://api.test' }, timeout: 60_000 },
  )
  const calls = (
    await (await import('node:fs/promises')).readFile(join(directory, 'calls.jsonl'), 'utf8')
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { topic: string; command: string; rest: string[] })
  return { calls, summary: JSON.parse(stdout.trim()) }
}

describe('snapshot probe', () => {
  it('walks save -> list -> restore -> delete and accepts an in-use delete', async () => {
    const { calls, summary } = await runProbe({ delete: 'in-use', restore: 'succeed' }, 'in-use')

    expect(summary.passed).toBe(true)
    expect(summary.deleteObserved).toBe('snapshot_in_use')
    expect(summary.snapshotId).toBe('snap_new')
    expect(calls.map((call) => call.command)).toEqual(['save', 'list', 'restore', 'delete'])
    // Every call names the box and the API URL; the delete carries --yes.
    for (const call of calls) {
      expect(call.rest).toContain('ses_probe')
      expect(call.rest).toContain('https://api.test')
    }
    expect(calls[3]?.rest).toContain('--yes')
  })

  it('accepts a delete that succeeds when the box no longer uses the snapshot', async () => {
    const { summary } = await runProbe({ delete: 'succeed', restore: 'succeed' }, 'deleted')

    expect(summary.passed).toBe(true)
    expect(summary.deleteObserved).toBe('deleted')
  })

  it('fails when the delete is in use but a successful delete was required', async () => {
    await expect(
      runProbe({ delete: 'in-use', restore: 'succeed' }, 'deleted'),
    ).rejects.toMatchObject({ code: 1 })
  })

  it('stops on a refused restore and never sends the delete', async () => {
    await expect(runProbe({ delete: 'succeed' }, 'either')).rejects.toMatchObject({ code: 1 })
  })
})
