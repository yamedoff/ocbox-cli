import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process'
import { shellJoinArgv } from '../platform/shell-quote.js'

const MAX_CAPTURE_BYTES = 4 * 1024 * 1024

/** The small transport surface used by remote agents and reusable by other SSH features. */
export interface SshSpawnOptions extends Omit<SpawnOptions, 'shell'> {
  readonly allocateTty?: boolean | undefined
  readonly port?: number | undefined
  readonly sensitiveUsername?: boolean | undefined
}

export interface SshResult {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: Buffer
  readonly stderr: Buffer
  readonly truncated: boolean
}

export class SshCommandError extends Error {
  constructor(readonly exitCode: number | null) {
    super(
      exitCode === null
        ? 'The SSH command ended unexpectedly'
        : `The SSH command failed with exit code ${exitCode}`,
    )
    this.name = 'SshCommandError'
  }
}

export function assertSshDestination(destination: string): void {
  if (
    destination.length === 0 ||
    destination.length > 1_024 ||
    destination.startsWith('-') ||
    /\s/.test(destination) ||
    [...destination].some((character) => {
      const code = character.codePointAt(0) ?? 0
      return code <= 31 || code === 127
    })
  ) {
    throw new TypeError('The SSH host must be one non-empty SSH destination')
  }
}

/** Selects the OpenSSH executable without routing through a host shell. */
export function systemSshExecutable(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'ssh.exe' : 'ssh'
}

/**
 * Builds a system-ssh argv with no local shell. `undefined` opens a login shell;
 * a supplied argv becomes one POSIX-quoted remote command. ControlMaster is off
 * so every caller owns an exclusive stdio channel and leaves no control socket.
 */
export function sshArguments(
  destination: string,
  remoteArgv?: readonly string[],
  allocateTty = false,
  port?: number,
  sensitiveUsername = false,
): string[] {
  assertSshDestination(destination)
  if (
    remoteArgv !== undefined &&
    (remoteArgv.length === 0 || remoteArgv.some((argument) => argument.includes('\u0000')))
  ) {
    throw new TypeError('A remote command without NUL bytes is required')
  }
  if (port !== undefined && (!Number.isSafeInteger(port) || port < 1 || port > 65_535)) {
    throw new TypeError('The SSH port must be an integer between 1 and 65535')
  }
  return [
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    ...(sensitiveUsername ? ['-o', 'LogLevel=QUIET', '-o', 'NumberOfPasswordPrompts=0'] : []),
    ...(port === undefined ? [] : ['-p', String(port)]),
    allocateTty ? '-tt' : '-T',
    '--',
    destination,
    ...(remoteArgv === undefined ? [] : [shellJoinArgv(remoteArgv)]),
  ]
}

export function spawnSsh(
  destination: string,
  remoteArgv: readonly string[] | undefined,
  options: SshSpawnOptions = {},
): ChildProcess {
  const { allocateTty = false, port, sensitiveUsername = false, ...spawnOptions } = options
  return spawn(
    systemSshExecutable(),
    sshArguments(destination, remoteArgv, allocateTty, port, sensitiveUsername),
    {
      ...spawnOptions,
      shell: false,
      windowsHide: true,
    },
  )
}

/** Captures bounded output; raw stderr is deliberately excluded from thrown errors. */
export async function runSsh(
  destination: string,
  remoteArgv: readonly string[],
  input?: Uint8Array,
): Promise<SshResult> {
  const child = spawnSsh(destination, remoteArgv, {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  if (child.stdin === null || child.stdout === null || child.stderr === null) {
    child.kill('SIGTERM')
    throw new Error('SSH stdio could not be opened')
  }
  const outcome = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('error', () => resolve({ code: null, signal: null }))
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  let truncated = false
  const capture = (stream: NodeJS.ReadableStream): Promise<Buffer> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = []
      let size = 0
      stream.on('data', (chunk: Buffer) => {
        const remaining = MAX_CAPTURE_BYTES - size
        if (chunk.byteLength > remaining) truncated = true
        if (remaining <= 0) return
        const kept = chunk.subarray(0, remaining)
        chunks.push(kept)
        size += kept.byteLength
      })
      stream.once('end', () => resolve(Buffer.concat(chunks)))
      stream.once('error', () => resolve(Buffer.concat(chunks)))
    })
  const capturedStdout = capture(child.stdout)
  const capturedStderr = capture(child.stderr)
  child.stdin.once('error', () => {})
  child.stdin.end(input)
  const [stdout, stderr] = await Promise.all([capturedStdout, capturedStderr])
  return { ...(await outcome), stdout, stderr, truncated }
}

// These scripts receive only fixed relative paths. Settings and dummy keys travel on stdin,
// never in argv or diagnostics. Node resolves HOME on the remote side of SSH.
const SAFE_PATH_SCRIPT = `
const path = require('node:path');
const home = require('node:os').homedir();
const relative = process.argv[1] || '';
if (!/^(?:[A-Za-z0-9._-]+\\/)*[A-Za-z0-9._-]+$/.test(relative) || relative.split('/').includes('..')) process.exit(2);
const target = path.join(home, relative);
`

const READ_SCRIPT = `${SAFE_PATH_SCRIPT}
try {
  const stat = require('node:fs').lstatSync(target);
  if (!stat.isFile() || stat.isSymbolicLink()) process.exit(3);
  process.stdout.write(require('node:fs').readFileSync(target));
} catch (error) {
  if (error && error.code === 'ENOENT') process.exit(4);
  process.exit(1);
}
`

const WRITE_SCRIPT = `${SAFE_PATH_SCRIPT}
const mode = Number(process.argv[2]);
if (mode !== 0o600 && mode !== 0o700) process.exit(2);
(async () => {
  const fs = require('node:fs');
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > ${MAX_CAPTURE_BYTES}) process.exit(5);
    chunks.push(chunk);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = target + '.ocbox-' + process.pid + '-' + Date.now() + '.tmp';
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'wx', mode);
    fs.writeFileSync(descriptor, Buffer.concat(chunks));
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, target);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    try { fs.unlinkSync(temporary); } catch {}
  }
})().catch(() => process.exit(1));
`

const REMOVE_SCRIPT = `${SAFE_PATH_SCRIPT}
try {
  const stat = require('node:fs').lstatSync(target);
  if (!stat.isFile() && !stat.isSymbolicLink()) process.exit(3);
  require('node:fs').unlinkSync(target);
} catch (error) {
  if (!error || error.code !== 'ENOENT') process.exit(1);
}
`

export interface RemoteFiles {
  read(relativePath: string): Promise<Buffer | null>
  write(relativePath: string, contents: Uint8Array, mode?: 0o600 | 0o700): Promise<void>
  remove(relativePath: string): Promise<void>
}

export class SystemSshFiles implements RemoteFiles {
  constructor(readonly destination: string) {
    assertSshDestination(destination)
  }

  async run(remoteArgv: readonly string[], input?: Uint8Array): Promise<Buffer> {
    const result = await runSsh(this.destination, remoteArgv, input)
    if (result.truncated) throw new Error('The SSH command output exceeded its safety limit')
    if (result.code !== 0 || result.signal !== null) throw new SshCommandError(result.code)
    return result.stdout
  }

  async read(relativePath: string): Promise<Buffer | null> {
    const result = await runSsh(this.destination, ['node', '-e', READ_SCRIPT, relativePath])
    if (result.truncated) throw new Error('The remote file exceeded its safe read limit')
    if (result.code === 4) return null
    if (result.code !== 0 || result.signal !== null) throw new SshCommandError(result.code)
    return result.stdout
  }

  async write(
    relativePath: string,
    contents: Uint8Array,
    mode: 0o600 | 0o700 = 0o600,
  ): Promise<void> {
    await this.run(['node', '-e', WRITE_SCRIPT, relativePath, String(mode)], contents)
  }

  async remove(relativePath: string): Promise<void> {
    await this.run(['node', '-e', REMOVE_SCRIPT, relativePath])
  }

  spawn(remoteArgv: readonly string[], options: SshSpawnOptions = {}): ChildProcess {
    return spawnSsh(this.destination, remoteArgv, options)
  }
}
