#!/usr/bin/env node
import { spawn } from 'node:child_process'
/**
 * Live snapshot contract probe: drives the installed `ocbox` through
 * save -> list -> restore -> delete on one named box and prints each step's
 * wall time.
 *
 *   OCBOX_API_URL=https://api.example.test node scripts/probe-snapshots.mjs \
 *     --box=ses_... [--cli=dist/index.js] [--expect-delete=in-use|deleted|either]
 *
 * The CLI must already be logged in for that API (`ocbox auth login`), and the
 * build must exist (`pnpm run build`) unless --cli names another binary. The
 * box must be a running v2 box; a box that cannot take snapshots is reported
 * as the contract's `snapshot_unsupported` refusal.
 *
 * The probe prints ids, states, reason codes and timings only. It never prints
 * a token, a credential, a request body or the environment.
 *
 * The delete step is expected to be refused in one specific way: a box that was
 * restored from a snapshot keeps that snapshot alive at the provider, so the
 * published contract refuses deleting it with `snapshot_in_use` until the box is
 * gone (openapi/openapi.yaml deleteSnapshot; the Session decides it before any
 * provider call). Pass --expect-delete=deleted to require a successful delete
 * instead, or --expect-delete=either to accept both.
 *
 * This file is a live check. It is never run by the test suite against a real
 * API; test/scripts/probe-snapshots.test.ts runs it against a fake CLI.
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const defaultTimeoutMilliseconds = 15 * 60 * 1000

/** The steps one run walks, in order. */
export const STEPS = Object.freeze(['save', 'list', 'restore', 'delete'])

/** The three accepted delete expectations. */
export const DELETE_EXPECTATIONS = Object.freeze(['in-use', 'deleted', 'either'])

export function usage() {
  return `Usage: OCBOX_API_URL=<url> node scripts/probe-snapshots.mjs --box=<id> [options]

Runs save -> list -> restore -> delete through the installed ocbox CLI on one
named box and prints each step's wall time and outcome.

Options:
  --box <id>              Box selector: a hosted ses_ id, a bnd_ id or a local id (required)
  --cli <path>            CLI entry point (default: dist/index.js, or OCBOX_BIN)
  --expect-delete <mode>  in-use (default), deleted or either
  --timeout-ms <n>        Per-step deadline (default ${defaultTimeoutMilliseconds})
  --format <mode>         "text" (default) or "json"
  --help                  Show this help

The CLI must already be logged in for OCBOX_API_URL. Only ids, states, reason
codes and timings are printed; never a credential or the environment.`
}

function positiveInteger(value) {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

/** Reads the probe's own arguments; every value is bounded before it reaches the CLI. */
export function parseArguments(argv) {
  const options = {
    box: undefined,
    cli: process.env.OCBOX_BIN ?? join(root, 'dist', 'index.js'),
    expectDelete: 'in-use',
    format: 'text',
    help: false,
    timeoutMilliseconds: defaultTimeoutMilliseconds,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    const take = () =>
      argument.includes('=') ? argument.split('=').slice(1).join('=') : argv[++index]
    if (argument === '--help' || argument === '-h') {
      options.help = true
      continue
    }
    if (argument === '--box' || argument.startsWith('--box=')) {
      options.box = take()
      continue
    }
    if (argument === '--cli' || argument.startsWith('--cli=')) {
      options.cli = take()
      continue
    }
    if (argument === '--expect-delete' || argument.startsWith('--expect-delete=')) {
      options.expectDelete = take()
      continue
    }
    if (argument === '--format' || argument.startsWith('--format=')) {
      options.format = take()
      continue
    }
    if (argument === '--timeout-ms' || argument.startsWith('--timeout-ms=')) {
      const timeout = positiveInteger(take())
      if (timeout === null) throw new Error('usage: --timeout-ms must be a positive integer')
      options.timeoutMilliseconds = timeout
      continue
    }
    throw new Error(`usage: unknown argument ${argument}`)
  }
  if (options.help) return options
  if (typeof options.box !== 'string' || options.box.trim().length === 0)
    throw new Error('usage: --box=<id> is required')
  if (!DELETE_EXPECTATIONS.includes(options.expectDelete))
    throw new Error(`usage: --expect-delete must be one of ${DELETE_EXPECTATIONS.join(', ')}`)
  if (options.format !== 'text' && options.format !== 'json')
    throw new Error('usage: --format must be text or json')
  return options
}

/** One CLI run: its stdout, stderr, exit code and wall time. */
function runCli(cli, args, timeoutMilliseconds, environment) {
  return new Promise((done, fail) => {
    const started = performance.now()
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: root,
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMilliseconds)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      fail(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      done({
        durationMs: Math.round(performance.now() - started),
        exitCode: code,
        stderr,
        stdout,
        timedOut,
      })
    })
  })
}

/** The one JSON envelope a `--json` command prints, or null when the output is not one. */
function envelopeOf(text) {
  try {
    const value = JSON.parse(text)
    return value !== null && typeof value === 'object' && value.kind === 'result' ? value : null
  } catch {
    return null
  }
}

/** The error envelope a failed command printed, reduced to the fields that are safe to report. */
function failureOf(text) {
  try {
    const value = JSON.parse(text)
    if (value?.kind !== 'error' || value?.data === undefined) return null
    const details = value.data.details ?? {}
    return {
      code: typeof value.data.code === 'string' ? value.data.code : null,
      message: typeof value.data.message === 'string' ? value.data.message : null,
      nextStep: typeof details.nextStep === 'string' ? details.nextStep : null,
      reasonCode: typeof details.reasonCode === 'string' ? details.reasonCode : null,
    }
  } catch {
    return null
  }
}

/** Runs one probe step and turns its process result into a step report. */
async function step(name, cli, args, timeoutMilliseconds, environment) {
  const result = await runCli(cli, args, timeoutMilliseconds, environment)
  if (result.timedOut)
    return {
      durationMs: result.durationMs,
      name,
      outcome: 'timeout',
      status: 'failed',
    }
  const envelope = envelopeOf(result.stdout)
  if ((result.exitCode ?? 1) === 0) {
    return {
      data: envelope?.data ?? null,
      durationMs: result.durationMs,
      name,
      outcome: envelope?.name ?? 'ok',
      status: 'ok',
    }
  }
  const failure = failureOf(result.stderr) ?? failureOf(result.stdout)
  return {
    durationMs: result.durationMs,
    failure,
    name,
    outcome: failure?.reasonCode ?? 'error',
    status: 'failed',
  }
}

/** The snapshot id a save produced: its own field, else the newest listed snapshot. */
function savedSnapshotId(saved, listed) {
  const reported = saved?.data?.snapshotId
  if (typeof reported === 'string' && reported.length > 0) return { id: reported, source: 'save' }
  const newest = listed?.data?.snapshots?.[0]
  if (typeof newest?.id === 'string' && newest.id.length > 0)
    return { id: newest.id, source: 'list' }
  return { id: null, source: null }
}

/**
 * One full run: save, list, restore, delete. Each step keeps its own timing;
 * the delete step is judged against the requested expectation, because a box
 * restored from a snapshot keeps that snapshot in use.
 */
export async function probeSnapshots(options, environment = process.env) {
  const apiUrl = environment.OCBOX_API_URL
  if (typeof apiUrl !== 'string' || apiUrl.trim().length === 0)
    throw new Error('OCBOX_API_URL is required; point it at the API the CLI is logged in for')
  const cli = resolve(options.cli)
  if (!existsSync(cli))
    throw new Error(`CLI entry point not found: ${options.cli} (run pnpm run build)`)
  const common = ['--api-url', apiUrl, '--json']
  const box = options.box
  const deadline = options.timeoutMilliseconds ?? defaultTimeoutMilliseconds
  const reports = []

  const saved = await step('save', cli, ['snapshot', 'save', box, ...common], deadline, environment)
  reports.push(saved)
  if (saved.status !== 'ok') return finish(reports)

  const listed = await step(
    'list',
    cli,
    ['snapshot', 'list', box, ...common],
    deadline,
    environment,
  )
  reports.push(listed)
  if (listed.status !== 'ok') return finish(reports)

  const named = savedSnapshotId(saved, listed)
  if (named.id === null) {
    reports.push({
      durationMs: 0,
      name: 'restore',
      outcome: 'snapshot_id_unknown',
      status: 'failed',
    })
    return finish(reports)
  }
  reports.restoredSnapshot = named

  const restored = await step(
    'restore',
    cli,
    ['snapshot', 'restore', named.id, box, ...common],
    deadline,
    environment,
  )
  reports.push(restored)
  if (restored.status !== 'ok') return finish(reports)

  // The restore makes this snapshot the running box's source. The contract
  // refuses deleting it with snapshot_in_use until the box is gone; a delete
  // that succeeds is reported too, and --expect-delete decides which counts.
  const deleted = await step(
    'delete',
    cli,
    ['snapshot', 'delete', named.id, box, '--yes', ...common],
    deadline,
    environment,
  )
  reports.push(deleted)
  return finish(reports, options.expectDelete)
}

/** Builds the run's verdict: every step but delete clean, and the delete as expected. */
function finish(reports, expectDelete = 'in-use') {
  const byName = Object.fromEntries(reports.map((report) => [report.name, report]))
  let deleteObserved = 'not_run'
  const deleted = byName.delete
  if (deleted !== undefined) {
    if (deleted.status === 'ok') deleteObserved = 'deleted'
    else deleteObserved = deleted.failure?.reasonCode ?? 'error'
  }
  const deleteOk =
    deleted === undefined
      ? false
      : expectDelete === 'either'
        ? deleteObserved === 'deleted' || deleteObserved === 'snapshot_in_use'
        : expectDelete === 'deleted'
          ? deleteObserved === 'deleted'
          : deleteObserved === 'snapshot_in_use'
  // The delete step is judged by `expectDelete` alone: an in-use refusal is the
  // contract's documented answer for a snapshot the running box was restored
  // from, so it is a passing step when that is what the probe expected.
  const failed = reports.find((report) => report.status === 'failed' && report.name !== 'delete')
  return {
    deleteExpected: expectDelete,
    deleteObserved,
    passed: failed === undefined && deleteOk && reports.length === STEPS.length,
    reports,
    snapshotId: reports.restoredSnapshot?.id ?? null,
    snapshotIdSource: reports.restoredSnapshot?.source ?? null,
    totalMs: reports.reduce((sum, report) => sum + report.durationMs, 0),
  }
}

/** One human line per step plus the total. */
export function renderText(summary) {
  const lines = summary.reports.map((report) => {
    const outcome =
      report.status === 'ok'
        ? report.name === 'list'
          ? `ok  count=${String(report.data?.snapshots?.length ?? 0)}`
          : `ok  ${report.outcome}`
        : `failed  ${report.outcome}${report.failure?.message === undefined ? '' : `: ${report.failure.message}`}`
    return `${report.name.padEnd(8)} ${outcome} (${report.durationMs} ms)`
  })
  lines.push(`snapshot ${summary.snapshotId ?? 'unknown'} (${summary.snapshotIdSource ?? 'no id'})`)
  lines.push(`delete expected ${summary.deleteExpected}, observed ${summary.deleteObserved}`)
  lines.push(`total ${summary.totalMs} ms`)
  lines.push(summary.passed ? 'probe passed' : 'probe failed')
  return lines.join('\n')
}

async function main() {
  let options
  try {
    options = parseArguments(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'invalid arguments')
    process.exitCode = 2
    return
  }
  if (options.help) {
    console.log(usage())
    return
  }
  try {
    const summary = await probeSnapshots(options)
    if (options.format === 'json') console.log(JSON.stringify(summary))
    else console.log(renderText(summary))
    process.exitCode = summary.passed ? 0 : 1
  } catch (error) {
    // The message is one of the probe's own; never an echoed response body.
    console.error(error instanceof Error ? error.message : 'probe failed')
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main()
