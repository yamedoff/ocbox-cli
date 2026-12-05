import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import type { ExecEvent } from '../../src/contracts.js'
import { HelperRequestSchema } from '../../src/execution/helper-protocol.js'
import { runExecutionHelper } from '../../src/execution/helper-runtime.js'

const temporaryDirectories: string[] = []
// Descendants a test deliberately leaves running, with the pid file each one
// writes. They are killed here rather than left for the heartbeat to stop on
// its own: a live process still writing into a temp directory makes removing
// that directory racy. The pid file is re-read so cleanup kills the pid this
// descendant recorded, never one reused by an unrelated process.
const survivingDescendants: Array<{ pidFile: string; pid: number }> = []

async function waitForExit(pid: number, attempts = 500): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await delay(10)
  }
}

async function stopSurvivingDescendants(): Promise<void> {
  for (const recorded of survivingDescendants.splice(0)) {
    const fromFile = Number(await readFile(recorded.pidFile, 'utf8').catch(() => Number.NaN))
    const pid = Number.isInteger(fromFile) && fromFile > 0 ? fromFile : recorded.pid
    // pid 0 means the caller's own process group, so it must never be passed
    // to kill: only a positive pid from the record is ever signalled.
    if (!Number.isInteger(pid) || pid <= 0) continue
    // The process may have exited already, or something else may hold the pid
    // after a reboot or a wrapped pid space; killing a missing pid is a no-op.
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
    await waitForExit(pid)
  }
}

afterEach(async () => {
  // Wait for every surviving descendant to exit before the cleanup below, so a
  // heartbeat can't land in the directory between the last unlink and rmdir.
  await stopSurvivingDescendants()
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, {
      recursive: true,
      force: true,
      // The heartbeats are synchronous and stop before the rmdir; the retries
      // cover a file whose write raced the termination on a loaded runner.
      maxRetries: 10,
      retryDelay: 50,
    })
  }
})

function request(argv: readonly string[], timeoutMilliseconds: number | null = null) {
  return HelperRequestSchema.parse({
    version: 1,
    executionId: crypto.randomUUID(),
    command: { mode: 'argv', argv },
    workingDirectory: null,
    environment: {},
    timeoutMilliseconds,
  })
}

async function execute(
  argv: readonly string[],
  options: { readonly timeoutMilliseconds?: number; readonly signal?: AbortSignal } = {},
) {
  const events: ExecEvent[] = []
  const result = await runExecutionHelper(
    request(argv, options.timeoutMilliseconds ?? null),
    async (event) => {
      events.push(event)
    },
    {
      supportsBash: process.platform !== 'win32',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  )
  return { events, result }
}

function output(events: readonly ExecEvent[], stream: 'stdout' | 'stderr'): Buffer {
  return Buffer.concat(
    events
      .filter((event) => event.type === stream)
      .map((event) => Buffer.from(event.type === stream ? event.data : new Uint8Array())),
  )
}

describe('execution helper runtime', () => {
  it('passes spaces, Unicode and shell metacharacters as literal argv with shell disabled', async () => {
    const values = ['', 'two words', '日本語🙂', '$(echo unsafe)', '&|;<>()', '"quoted"']
    const { events, result } = await execute([
      process.execPath,
      '-e',
      'process.stdout.write(JSON.stringify(process.argv.slice(1)))',
      ...values,
    ])
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(output(events, 'stdout').toString('utf8'))).toEqual(values)
    expect(events.map((event) => event.sequence)).toEqual(events.map((_event, index) => index))
  })

  it('returns a normal remote result for a nonzero exit', async () => {
    const nonzero = await execute([process.execPath, '-e', 'process.exit(17)'])
    expect(nonzero.result).toMatchObject({ exitCode: 17, timedOut: false, cancelled: false })
  })

  it('keeps global event sequence ordered when a stdout sink is backpressured', async () => {
    let release: () => void = () => {}
    const stdoutBlocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const events: ExecEvent[] = []
    const running = runExecutionHelper(
      request([
        process.execPath,
        '-e',
        "process.stdout.write('stdout'); setTimeout(() => process.stderr.write('stderr'), 10)",
      ]),
      async (event) => {
        if (event.type === 'stdout') await stdoutBlocked
        events.push(event)
      },
      { supportsBash: process.platform !== 'win32' },
    )
    setTimeout(release, 50).unref()
    await running
    expect(events.map((event) => event.sequence)).toEqual(events.map((_event, index) => index))
  })

  it('rejects a missing executable as a typed before-start failure', async () => {
    const events: ExecEvent[] = []
    await expect(
      runExecutionHelper(
        request(['opencloudbox-definitely-missing-executable']),
        async (event) => {
          events.push(event)
        },
        { supportsBash: process.platform !== 'win32' },
      ),
    ).rejects.toMatchObject({
      code: 'EXECUTION_START_FAILED',
      failure: 'not_found',
    })
    expect(events).toEqual([])
  })

  it('cancels an active process and emits a typed terminal result', async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 40).unref()
    const { result } = await execute([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
      signal: controller.signal,
    })
    expect(result).toMatchObject({ exitCode: 130, cancelled: true, timedOut: false })
  })

  it('keeps an earlier user cancellation authoritative over a later timeout', async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 20).unref()
    const { result } = await execute([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
      signal: controller.signal,
      timeoutMilliseconds: 200,
    })
    expect(result).toMatchObject({ exitCode: 130, cancelled: true, timedOut: false })
  })

  it('cancellation terminates descendant processes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ocbox-exec-cancel-tree-'))
    temporaryDirectories.push(directory)
    const ready = join(directory, 'ready')
    const marker = join(directory, 'orphan-marker')
    // The grandchild heartbeats into the marker and reports ready only once it
    // has started. Aborting after ready exists removes the race between a fixed
    // abort timer and a slow runner starting the child processes.
    const childScript = [
      'setInterval(() => {',
      "  try { require('node:fs').writeFileSync(process.argv[1], String(Date.now())) } catch {}",
      '}, 20)',
      "require('node:fs').writeFileSync(process.argv[2], 'ready')",
    ].join('\n')
    const parentScript =
      "require('node:child_process').spawn(process.execPath, ['-e', process.argv[1], process.argv[2], process.argv[3]], {stdio:'ignore'}); setInterval(() => {}, 1000)"
    const controller = new AbortController()
    const running = execute([process.execPath, '-e', parentScript, childScript, marker, ready], {
      signal: controller.signal,
    })
    for (let attempt = 0; attempt < 300 && !existsSync(ready); attempt += 1) await delay(10)
    expect(existsSync(ready)).toBe(true)
    // Let the heartbeat produce the marker at least once, so its absence after
    // the killed run proves the process is gone rather than never having run.
    for (let attempt = 0; attempt < 300 && !existsSync(marker); attempt += 1) await delay(10)
    expect(existsSync(marker)).toBe(true)
    controller.abort()
    const { result } = await running
    expect(result).toMatchObject({ exitCode: 130, timedOut: false, cancelled: true })
    await rm(marker, { force: true })
    await delay(400)
    await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  // POSIX only: this case depends on signal handlers in a process group. The
  // Windows tree kill (`taskkill /t /f`) has no graceful phase to ignore.
  it.runIf(process.platform !== 'win32')(
    'cancellation kills a descendant that ignores SIGTERM after the direct child exits',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'ocbox-exec-cancel-stubborn-'))
      temporaryDirectories.push(directory)
      const ready = join(directory, 'ready')
      const marker = join(directory, 'orphan-marker')
      // The grandchild ignores the graceful signal and only then reports ready,
      // so the cancellation below cannot race its handler registration. Its
      // heartbeat proves survival; deleting the marker after the killed run and
      // finding it absent proves the process is gone, without waiting on one
      // scheduled write that a starved runner might not have reached yet.
      const childScript = [
        "process.on('SIGTERM', () => {})",
        'setInterval(() => {',
        "  try { require('node:fs').writeFileSync(process.argv[1], String(Date.now())) } catch {}",
        '}, 20)',
        "require('node:fs').writeFileSync(process.argv[2], 'ready')",
      ].join('\n')
      const parentScript =
        "require('node:child_process').spawn(process.execPath, ['-e', process.argv[1], process.argv[2], process.argv[3]], {stdio:'ignore'}); setInterval(() => {}, 1000)"
      const controller = new AbortController()
      const running = execute([process.execPath, '-e', parentScript, childScript, marker, ready], {
        signal: controller.signal,
      })
      for (let attempt = 0; attempt < 300 && !existsSync(ready); attempt += 1) await delay(10)
      expect(existsSync(ready)).toBe(true)
      for (let attempt = 0; attempt < 300 && !existsSync(marker); attempt += 1) await delay(10)
      expect(existsSync(marker)).toBe(true)
      controller.abort()
      const { result } = await running
      expect(result).toMatchObject({ exitCode: 130, cancelled: true })
      await rm(marker, { force: true })
      await delay(400)
      await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
    },
    30_000,
  )

  // A run that completes on its own must leave descendants alone: a command
  // may intentionally start a background process. The parent has to exit while
  // the descendant is still running, or the descendant has already finished by
  // the time the run returns and a kill would be unreachable — and the test
  // would pass no matter what the runtime did. `unref()` lets the parent exit
  // immediately after spawning. The orphan stays in the direct child's process
  // group, so an escalation reaches it; the heartbeat then proves it is alive
  // after the run has returned, not merely that it started.
  it.runIf(process.platform !== 'win32')(
    'a normal completion does not kill a descendant that outlives the direct child',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'ocbox-exec-detach-'))
      temporaryDirectories.push(directory)
      const marker = join(directory, 'survivor-marker')
      const pidFile = join(directory, 'survivor-pid')
      // The heartbeat stops on its own after a few seconds: the test proves
      // the descendant outlives the run by that much, and a runtime that did
      // not kill it must not leave a process behind for the rest of the
      // suite. An escalation kills it before it would ever write again.
      // It also records its pid first thing so the cleanup can kill exactly
      // this descendant instead of whichever process holds its pid later.
      // Both files are written to a sibling and renamed into place: a plain
      // writeFileSync truncates first, and a reader that catches the empty
      // window would see no number at all.
      const childScript = [
        "const fs = require('node:fs')",
        'const publish = (path, value) => { fs.writeFileSync(`${path}.tmp`, value); fs.renameSync(`${path}.tmp`, path) }',
        'try {',
        '  publish(process.argv[2], String(process.pid))',
        '} catch {}',
        'const heartbeat = setInterval(() => {',
        '  try {',
        '    publish(process.argv[1], String(Date.now()))',
        '  } catch {}',
        '}, 50)',
        'setTimeout(() => clearInterval(heartbeat), 5_000)',
      ].join('\n')
      const parentScript = [
        "const child = require('node:child_process').spawn(process.execPath, ['-e', process.argv[1], process.argv[2], process.argv[3]], { stdio: 'ignore' })",
        'child.unref()',
      ].join('\n')
      const { result } = await execute([
        process.execPath,
        '-e',
        parentScript,
        childScript,
        marker,
        pidFile,
      ])
      // Wait for the descendant to record its pid before any assertion can
      // return early and skip the kill.
      for (let attempt = 0; attempt < 300 && !existsSync(pidFile); attempt += 1) await delay(10)
      const descendantPid = Number(await readFile(pidFile, 'utf8'))
      // Only a positive pid may reach the cleanup kill: pid 0 targets the
      // caller's own process group, so a malformed read must never be used.
      expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true)
      survivingDescendants.push({ pidFile, pid: descendantPid })
      expect(result).toMatchObject({ exitCode: 0, cancelled: false, timedOut: false })
      // The direct child is gone; a heartbeat from here on can only come from
      // the descendant, and a killed one would never write at all.
      for (let attempt = 0; attempt < 300 && !existsSync(marker); attempt += 1) await delay(10)
      const first = Number(await readFile(marker, 'utf8'))
      expect(Number.isFinite(first)).toBe(true)
      await delay(400)
      const second = Number(await readFile(marker, 'utf8'))
      expect(second).toBeGreaterThan(first)
    },
    30_000,
  )

  it('times out and terminates the descendant process tree without destroying session state', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ocbox-exec-tree-'))
    temporaryDirectories.push(directory)
    const marker = join(directory, 'orphan-marker')
    // A heartbeat rather than a one-shot write: if the grandchild survives the
    // timeout it keeps re-creating the marker, so the check below cannot pass
    // merely because a single write happened to land after the timeout.
    const childScript = [
      'setInterval(() => {',
      "  try { require('node:fs').writeFileSync(process.argv[1], String(Date.now())) } catch {}",
      '}, 20)',
    ].join('\n')
    const parentScript =
      "require('node:child_process').spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], {stdio:'ignore'}); setInterval(() => {}, 1000)"
    const { result } = await execute([process.execPath, '-e', parentScript, childScript, marker], {
      timeoutMilliseconds: 150,
    })
    expect(result).toMatchObject({ exitCode: 124, timedOut: true, cancelled: false })
    // Any write from before the kill is irrelevant; ask whether the heartbeat
    // is still alive after the run returned.
    await rm(marker, { force: true })
    await delay(400)
    await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.runIf(process.platform !== 'win32')('maps a remote signal to a terminal result', async () => {
    const { result } = await execute([
      process.execPath,
      '-e',
      "process.kill(process.pid, 'SIGTERM')",
    ])
    expect(result.signal).toBe('SIGTERM')
    expect(result.exitCode).toBe(143)
  })
})
