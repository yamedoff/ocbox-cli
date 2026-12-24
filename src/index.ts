#!/usr/bin/env node

import { trace } from './cli/trace.js'

// `performance.now()` counts from process start, so this is the entry phase.
// It is the first statement of the main module; everything before it is Node
// bootstrap and this small trace module.
trace.phase('entry')

// Windows has no standard SHELL variable. Without one, oclif synchronously
// queries the parent process through PowerShell/WMI without a deadline, which
// can stall even noninteractive auth commands. Use Windows' configured command
// interpreter for shell metadata, while honoring an explicitly configured SHELL.
// Product execution still uses its existing structured argv/provider boundary.
// This runs before the fast path so both entry shapes see one environment.
if (process.platform === 'win32' && process.env['SHELL'] === undefined) {
  process.env['SHELL'] = (process.env['COMSPEC'] ?? process.env['ComSpec'] ?? 'cmd.exe')
    .split(/[\\/]/)
    .at(-1)
}

// The fetch wrapper is installed before the API URL is known; this mutable
// origin is filled after the startup modules load and before the version gate.
// Requests outside it are printed as `:external` and never expose a URL.
let tracedApiOrigin: string | undefined
if (trace.enabled) {
  installHttpTraceLazily()
}

function installHttpTraceLazily(): void {
  // Imported only when `OCBOX_TRACE=1`; the default path never loads it.
  void import('./cli/trace.js').then(({ installHttpTrace }) =>
    installHttpTrace(trace, {
      isApiUrl: (url) => tracedApiOrigin !== undefined && url.origin === tracedApiOrigin,
    }),
  )
}

const argv = process.argv.slice(2)

/**
 * The fast path: `--version`, a bare `--help`, and `auth status` answer from
 * a handful of local reads without loading `@oclif/core`, `zod` or the API
 * client. Every other invocation (including `auth status --verify`, an
 * unrecognised flag, or a state file this path will not interpret) falls
 * through to oclif below, which is the only implementation of flag parsing,
 * errors and exit codes.
 */
const fastExitCode = (await runNewVerb(argv)) ?? (await runFastEntry(argv))
if (fastExitCode !== undefined) {
  // A normal completion, like oclif's own: pending I/O and process exit code
  // are honoured, and nothing else is loaded.
  process.exitCode = fastExitCode
} else {
  await reuseCompiledCode()
  await runOclif()
}

/**
 * Lets Node keep the compiled form of the CLI's own modules in the CLI's cache
 * directory, so the next command does not compile them again. It is the user's
 * own directory rather than Node's default in the shared temporary directory,
 * where another local user could write. An explicit `NODE_COMPILE_CACHE` wins.
 * Best effort: a cache that cannot be used costs one normal start.
 */
async function reuseCompiledCode(): Promise<void> {
  try {
    const { enableCompileCache } = await import('node:module')
    // Node 22.0 does not have it yet.
    if (typeof enableCompileCache !== 'function') return
    const { resolveCurrentPlatformPaths } = await import('./platform/paths.js')
    const { cacheDirectory } = resolveCurrentPlatformPaths()
    enableCompileCache(process.env['NODE_COMPILE_CACHE'] ?? `${cacheDirectory}/compiled`)
  } catch {
    // Never a reason for a command to fail.
  }
}

/** The new command set. It shares nothing with the commands below, which it is replacing. */
async function runNewVerb([verb, ...args]: readonly string[]): Promise<number | undefined> {
  const { isVerb } = await import('./verbs/names.js')
  if (!isVerb(verb)) return undefined
  await reuseCompiledCode()
  const { runVerb } = await import('./verbs/main.js')
  return runVerb(verb, args)
}

async function runFastEntry(args: readonly string[]): Promise<number | undefined> {
  try {
    const [first] = args
    // A bare invocation prints root help, exactly as oclif does.
    if (args.length === 0 || (args.length === 1 && (first === '--help' || first === 'help'))) {
      const { entryDirectory, rootHelpFromDisk } = await import('./cli/fast-help.js')
      const help = rootHelpFromDisk(entryDirectory(import.meta.url))
      if (help === undefined) return undefined
      process.stdout.write(help)
      return 0
    }
    if (first === '--version' || first === 'version' || first === '-v') {
      const { entryDirectory, versionFromDisk } = await import('./cli/fast-help.js')
      const line = versionFromDisk(entryDirectory(import.meta.url))
      if (line === undefined) return undefined
      process.stdout.write(`${line}\n`)
      return 0
    }
    if (first === 'auth' && args[1] === 'status') {
      const { runFastAuthStatus } = await import('./cli/fast-auth-status.js')
      return runFastAuthStatus(args)
    }
    return undefined
  } catch {
    // Any surprise in the fast path costs one framework start, never the command.
    return undefined
  }
}

async function runOclif(): Promise<void> {
  // The startup modules are loaded here rather than through static imports so
  // their cost is one measured phase instead of being spent before entry.
  const moduleLoadStarted = trace.enabled ? performance.now() : undefined
  const oclif: typeof import('@oclif/core') & { default?: typeof import('@oclif/core') } =
    await import('@oclif/core')
  const { printOutdatedNotice, startStartupVersionGate } = await import('./version/startup.js')
  const { apiUrlFromArgv } = await import('./version/gate.js')
  if (trace.enabled) {
    try {
      tracedApiOrigin = new URL(apiUrlFromArgv(argv)).origin
    } catch {
      tracedApiOrigin = undefined
    }
  }
  // The bundler inlines @oclif/core's CommonJS build as a default export; a
  // native ESM import exposes the same names directly. Accept both shapes.
  const execute = oclif.execute ?? oclif.default?.execute
  if (execute === undefined) throw new Error('@oclif/core did not export execute')
  if (moduleLoadStarted !== undefined) {
    trace.phase('module-load', { durationMs: performance.now() - moduleLoadStarted })
  }

  // The version gate starts beside the command, not in front of it. It is a
  // single bounded request (its own 500 ms timeout) whose answer only ever
  // produces a stderr notice, so racing it against the command removes the
  // wait from every networked invocation while keeping the same warning. A
  // failed or absent answer leaves the gate open, exactly as before.
  const gate = startStartupVersionGate(argv)

  // oclif owns argument parsing and the built-in help/version surface. Product
  // commands will be registered in later milestones.
  const commandStarted = trace.enabled ? performance.now() : undefined
  let commandPhaseWritten = false
  const writeCommandPhase = (): void => {
    if (commandPhaseWritten || commandStarted === undefined) return
    commandPhaseWritten = true
    trace.phase('command', { durationMs: performance.now() - commandStarted })
  }
  // oclif's error handler can call `process.exit` before `execute` settles; the
  // exit listener keeps the command phase line on that path too.
  if (commandStarted !== undefined) process.once('exit', writeCommandPhase)
  try {
    await execute({
      development: false,
      dir: import.meta.url,
    })
    // The command is done. Give an answer that is already in one turn to land
    // so its notice is not lost, then stop waiting: a gate that has not
    // answered by the end of the command never delays the process.
    //
    // The printed sentence is rebuilt from the version installed now, never
    // copied from the answer's own `message`: `ocbox update` can replace the
    // package while the request is in flight, and after a successful update
    // the notice is about the new copy, not the one that started the process.
    const settled = await Promise.race([
      gate?.check,
      new Promise<undefined>((resolve) => {
        setImmediate(() => resolve(undefined))
      }),
    ])
    if (settled !== undefined) await printOutdatedNotice(Promise.resolve(settled))
  } finally {
    writeCommandPhase()
    if (commandStarted !== undefined) process.removeListener('exit', writeCommandPhase)
    gate?.abort()
  }
}
