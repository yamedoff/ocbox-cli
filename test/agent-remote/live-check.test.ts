import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { parse } from 'smol-toml'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveAgentProxyPaths } from '../../src/agent-proxy/config.js'
import { AgentProxyProcess } from '../../src/agent-proxy/process.js'
import { remoteAgentSessionName } from '../../src/agent-remote/box-setup.js'

const execute = promisify(execFile)
const live = process.env['OCB_AGENT_REMOTE_LIVE_CHECK'] === '1' ? describe : describe.skip
const disconnectSeconds = Number(process.env['OCB_AGENT_REMOTE_DISCONNECT_SECONDS'] ?? 300)
const startupTimeoutMs = Number(process.env['OCB_AGENT_REMOTE_STARTUP_TIMEOUT_MS'] ?? 120_000)
const root = fileURLToPath(new URL('../..', import.meta.url))
const cliPath = join(root, 'dist/index.js')
const cleanups: Array<() => Promise<void> | void> = []
const commands: ChildProcess[] = []

afterEach(async () => {
  for (const command of commands.splice(0)) await terminate(command)
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.kill('SIGTERM')
  await Promise.race([exited, delay(2_000)])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await exited
  }
}

async function reservePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('No acceptance port')
  const closed = once(server, 'close')
  server.close()
  await closed
  return address.port
}

async function waitFor<Value>(
  read: () => Promise<Value | false> | Value | false,
  description: string,
  timeoutMs = 20_000,
  diagnostics?: () => string,
): Promise<Value> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== false) return value
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for ${description}: ${diagnostics?.() ?? 'no diagnostics'}`,
      )
    }
    await delay(50)
  }
}

interface FakeState {
  readonly pid: number
  readonly ticks: number
  readonly healthSuccesses: number
  readonly dummyValid: boolean
  readonly baseUrlValid: boolean
  readonly codexAuthOwned: boolean
  readonly vendorLoginFiles: boolean
}

async function readState(directory: string, agent: string): Promise<FakeState> {
  return JSON.parse(await readFile(join(directory, `${agent}-state.json`), 'utf8')) as FakeState
}

function fakeAgentSource(): string {
  return `#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const agent = path.basename(process.argv[1]);
const stateFile = path.join(os.homedir(), agent + '-state.json');
let ticks = 0;
let healthSuccesses = 0;
let provisionalPid = process.pid;
function settings() {
  if (agent === 'claude') {
    const value = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude/settings.json')));
    return { token: value.env.ANTHROPIC_AUTH_TOKEN, baseUrl: value.env.ANTHROPIC_BASE_URL };
  }
  const auth = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.codex/auth.json')));
  const config = fs.readFileSync(path.join(os.homedir(), '.codex/config.toml'), 'utf8');
  return {
    token: auth.OPENAI_API_KEY,
    baseUrl: config.includes('base_url = "http://127.0.0.1:8317/v1"') && config.includes('wire_api = "responses"') && config.includes('requires_openai_auth = true') ? 'valid' : 'invalid',
    authOwned: Object.keys(auth).length === 1 && Object.hasOwn(auth, 'OPENAI_API_KEY'),
  };
}
function report() {
  let value = {};
  try { value = settings(); } catch {}
  const state = {
    pid: process.pid,
    ticks,
    healthSuccesses,
    dummyValid: typeof value.token === 'string' && /^ocbox-host-/.test(value.token),
    baseUrlValid: value.baseUrl === (agent === 'claude' ? 'http://127.0.0.1:8317' : 'valid'),
    codexAuthOwned: agent !== 'codex' || value.authOwned === true,
    vendorLoginFiles: ['.claude.json', '.claude/credentials.json'].some((file) => fs.existsSync(path.join(os.homedir(), file))),
  };
  const temporary = stateFile + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(state));
  fs.renameSync(temporary, stateFile);
}
function health() {
  const request = http.get({ host: '127.0.0.1', port: 8317, path: '/healthz', timeout: 500 }, (response) => {
    const chunks = [];
    response.on('data', (chunk) => chunks.push(chunk));
    response.on('end', () => {
      try {
        if (response.statusCode === 200 && JSON.parse(Buffer.concat(chunks)).status === 'ok') healthSuccesses++;
      } catch {}
      report();
    });
  });
  request.on('error', () => report());
  request.on('timeout', () => request.destroy());
}
report();
setInterval(() => { ticks++; report(); }, 250);
setInterval(health, 500);
process.on('SIGTERM', () => { report(); process.exit(0); });
`
}

interface LiveLayout {
  readonly remoteHome: string
  readonly localState: string
  readonly localEnvironment: NodeJS.ProcessEnv
  readonly sshLog: string
  readonly sshConfig: string
  readonly tmuxDirectory: string
}

async function startIsolatedSshd(directory: string): Promise<LiveLayout> {
  const remoteHome = join(directory, 'remote-home')
  const localState = join(directory, 'local-state')
  const localBin = join(directory, 'local-bin')
  const fakeBin = join(directory, 'fake-bin')
  const tmuxDirectory = join(directory, 'tmux-private')
  await Promise.all([
    mkdir(remoteHome, { recursive: true, mode: 0o700 }),
    mkdir(localState, { recursive: true, mode: 0o700 }),
    mkdir(localBin, { mode: 0o700 }),
    mkdir(fakeBin, { mode: 0o700 }),
    mkdir(tmuxDirectory, { mode: 0o700 }),
  ])
  for (const agent of ['claude', 'codex']) {
    const executable = join(fakeBin, agent)
    await writeFile(executable, fakeAgentSource(), { mode: 0o700 })
    await chmod(executable, 0o700)
  }

  const hostKey = join(directory, 'host-key')
  const clientKey = join(directory, 'client-key')
  await execute('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey])
  await execute('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', clientKey])
  const authorizedKeys = join(directory, 'authorized-keys')
  await writeFile(authorizedKeys, await readFile(`${clientKey}.pub`), { mode: 0o600 })
  const username = userInfo().username
  const port = await reservePort()
  const sshdConfig = join(directory, 'sshd_config')
  const networkNamespace = spawn(
    'unshare',
    ['--net', '/bin/sh', '-c', '/usr/sbin/ip link set lo up && exec sleep infinity'],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  networkNamespace.stderr.resume()
  if (networkNamespace.pid === undefined) throw new Error('No private network namespace PID')
  const namespacePid = networkNamespace.pid
  cleanups.push(() => terminate(networkNamespace))
  await waitFor(async () => {
    if (networkNamespace.exitCode !== null || networkNamespace.signalCode !== null) {
      throw new Error('The private network namespace exited during startup')
    }
    try {
      await execute('nsenter', [
        `--net=/proc/${namespacePid}/ns/net`,
        '/usr/sbin/ip',
        'link',
        'show',
        'lo',
      ])
      return true
    } catch {
      return false
    }
  }, 'private loopback namespace')
  const privateCommand = join(directory, 'private-command')
  await writeFile(
    privateCommand,
    `#!/bin/sh\nexport HOME=${remoteHome}\nexport PATH=${fakeBin}:/opt/node-v24.20.0-linux-x64/bin:/usr/bin:/bin\nexport TMUX_TMPDIR=${tmuxDirectory}\ncd "$HOME" || exit 1\nexec nsenter --net=/proc/${namespacePid}/ns/net /bin/sh -c "$SSH_ORIGINAL_COMMAND"\n`,
    { mode: 0o700 },
  )
  await chmod(privateCommand, 0o700)
  await writeFile(
    sshdConfig,
    [
      `Port ${port}`,
      'ListenAddress 127.0.0.1',
      'AddressFamily inet',
      `HostKey ${hostKey}`,
      `PidFile ${join(directory, 'sshd.pid')}`,
      `AuthorizedKeysFile ${authorizedKeys}`,
      `AllowUsers ${username}`,
      'UsePAM no',
      'PubkeyAuthentication yes',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'StrictModes no',
      'LogLevel ERROR',
      `ForceCommand ${privateCommand}`,
      `SetEnv HOME=${remoteHome}`,
      `SetEnv PATH=${fakeBin}:/opt/node-v24.20.0-linux-x64/bin:/usr/bin:/bin`,
      `SetEnv TMUX_TMPDIR=${tmuxDirectory}`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
  await execute('/usr/sbin/sshd', ['-t', '-f', sshdConfig])
  const sshd = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', sshdConfig], {
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  sshd.stderr.resume()
  cleanups.push(() => terminate(sshd))
  await waitFor(async () => {
    if (sshd.exitCode !== null) throw new Error('Isolated sshd exited during startup')
    const socket = createConnection({ host: '127.0.0.1', port })
    const connected = await new Promise<boolean>((resolve) => {
      socket.once('connect', () => resolve(true))
      socket.once('error', () => resolve(false))
    })
    socket.destroy()
    return connected
  }, 'isolated sshd')

  const sshConfig = join(directory, 'ssh_config')
  await writeFile(
    sshConfig,
    [
      'Host localhost',
      'HostName 127.0.0.1',
      `Port ${port}`,
      `User ${username}`,
      `IdentityFile ${clientKey}`,
      'IdentitiesOnly yes',
      'StrictHostKeyChecking no',
      `UserKnownHostsFile ${join(directory, 'known-hosts')}`,
      'LogLevel ERROR',
      'BatchMode yes',
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
  const sshLog = join(directory, 'ssh-processes.log')
  await writeFile(sshLog, '')
  const wrapper = join(localBin, 'ssh')
  await writeFile(
    wrapper,
    `#!/bin/sh\nprintf '%s ' "$$" "$@" >> ${sshLog}\nprintf '\\n' >> ${sshLog}\nexec /usr/bin/ssh -F ${sshConfig} "$@"\n`,
    { mode: 0o700 },
  )
  await chmod(wrapper, 0o700)
  const localEnvironment = {
    ...process.env,
    PATH: `${localBin}:${process.env['PATH'] ?? ''}`,
    NO_COLOR: '1',
    TERM: 'xterm-256color',
  }
  return { remoteHome, localState, localEnvironment, sshLog, sshConfig, tmuxDirectory }
}

interface RunningCommand {
  readonly child: ChildProcess
  readonly exited: Promise<number | null>
  readonly diagnostics: () => string
}

function startAgent(layout: LiveLayout, agent: 'claude' | 'codex'): RunningCommand {
  const child = spawn(
    process.execPath,
    [cliPath, agent, '--host', 'localhost', '--state-dir', layout.localState],
    { env: layout.localEnvironment, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  const output: Buffer[] = []
  child.stdout.on('data', (chunk: Buffer) => output.push(chunk))
  child.stderr.on('data', (chunk: Buffer) => output.push(chunk))
  commands.push(child)
  const exited = once(child, 'close').then(([code]) => (typeof code === 'number' ? code : null))
  return { child, exited, diagnostics: () => Buffer.concat(output).toString('utf8') }
}

async function waitForTmuxAttachment(
  layout: LiveLayout,
  agent: 'claude' | 'codex',
  command: RunningCommand,
): Promise<void> {
  let lastError = 'no tmux response'
  await waitFor(
    async () => {
      try {
        const { stdout } = await execute(
          'tmux',
          [
            'list-clients',
            '-t',
            `=${remoteAgentSessionName(agent, 'localhost')}`,
            '-F',
            '#{client_pid}',
          ],
          { env: { ...process.env, TMUX_TMPDIR: layout.tmuxDirectory } },
        )
        return stdout.trim().length > 0
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        return false
      }
    },
    `${agent} tmux client attachment`,
    20_000,
    () => `${lastError}\n${command.diagnostics()}`,
  )
}

async function detach(
  command: RunningCommand,
  layout: LiveLayout,
  agent: 'claude' | 'codex',
): Promise<void> {
  if (command.child.exitCode !== null) throw new Error('Remote agent command exited before detach')
  await execute('tmux', ['detach-client', '-s', `=${remoteAgentSessionName(agent, 'localhost')}`], {
    env: { ...process.env, TMUX_TMPDIR: layout.tmuxDirectory },
  })
  const deadline = Date.now() + 10_000
  while (command.child.exitCode === null) {
    if (Date.now() >= deadline) throw new Error('Timed out detaching the remote agent')
    await delay(25)
  }
  expect(await command.exited).toBe(0)
}

async function sshLines(path: string): Promise<string[]> {
  return (await readFile(path, 'utf8')).split('\n').filter((line) => line.length > 0)
}

async function killCurrentAttachment(layout: LiveLayout): Promise<void> {
  const lines = await sshLines(layout.sshLog)
  const attachment = [...lines]
    .reverse()
    .find((line) => line.includes(' -tt ') && line.includes('tmux new-session'))
  if (attachment === undefined) throw new Error('No owned SSH attachment was recorded')
  const pid = Number(attachment.split(' ')[0])
  process.kill(pid, 'SIGKILL')
}

async function exerciseReconnect(
  layout: LiveLayout,
  agent: 'claude' | 'codex',
): Promise<FakeState> {
  const beforeLines = (await sshLines(layout.sshLog)).filter((line) =>
    line.includes('tmux new-session'),
  ).length
  const command = startAgent(layout, agent)
  const initial = await waitFor(
    async () => {
      if (command.child.exitCode !== null || command.child.signalCode !== null) {
        throw new Error(`${agent} command exited during setup: ${command.diagnostics()}`)
      }
      try {
        const state = await readState(layout.remoteHome, agent)
        return state.healthSuccesses > 0 ? state : false
      } catch {
        return false
      }
    },
    `${agent} through the real SSH bridge`,
    startupTimeoutMs,
    command.diagnostics,
  )
  expect(initial.dummyValid).toBe(true)
  expect(initial.baseUrlValid).toBe(true)
  expect(initial.codexAuthOwned).toBe(true)
  expect(initial.vendorLoginFiles).toBe(false)
  await waitForTmuxAttachment(layout, agent, command)

  await killCurrentAttachment(layout)
  await waitFor(
    async () => {
      const count = (await sshLines(layout.sshLog)).filter((line) =>
        line.includes('tmux new-session'),
      ).length
      return count > beforeLines + 1
    },
    `${agent} automatic SSH reconnect`,
    30_000,
  )
  const reconnected = await waitFor(async () => {
    const state = await readState(layout.remoteHome, agent)
    return state.healthSuccesses > initial.healthSuccesses ? state : false
  }, `${agent} health after reconnect`)
  expect(reconnected.pid).toBe(initial.pid)
  await waitForTmuxAttachment(layout, agent, command)
  await detach(command, layout, agent)
  return reconnected
}

live('remote agent localhost acceptance', () => {
  it(
    'preserves/restores settings and survives SSH loss and a five-minute detached interval',
    async () => {
      expect(Number.isInteger(disconnectSeconds) && disconnectSeconds >= 1).toBe(true)
      const directory = await mkdtemp(join(tmpdir(), 'ocbox-agent-remote-live-'))
      const layout = await startIsolatedSshd(directory)
      cleanups.push(() => {
        if (process.env['OCB_AGENT_REMOTE_KEEP_TMP'] === '1') {
          process.stdout.write(`AGENT_REMOTE_TMP=${directory}\n`)
          return
        }
        return rm(directory, { recursive: true, force: true })
      })
      cleanups.push(async () => {
        const paths = resolveAgentProxyPaths(layout.localState)
        await new AgentProxyProcess(paths).stop().catch(() => undefined)
      })
      cleanups.push(async () => {
        for (const agent of ['claude', 'codex'] as const) {
          await execute(
            'tmux',
            ['kill-session', '-t', `=${remoteAgentSessionName(agent, 'localhost')}`],
            { env: { ...process.env, TMUX_TMPDIR: layout.tmuxDirectory } },
          ).catch(() => undefined)
        }
        for (const pid of ownedSshPids(await sshLines(layout.sshLog))) {
          const commandLine = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')
          if (commandLine.includes(layout.sshConfig)) {
            try {
              process.kill(Number(pid), 'SIGKILL')
            } catch {
              // This exact private SSH process exited between inspection and cleanup.
            }
          }
        }
      })

      const originalClaude = '{"model":"user-model","env":{"USER_VALUE":"keep"}}\n'
      const originalCodex = 'model_provider = "user-provider"\n\n[other]\nvalue = 42\n'
      const originalAuth = '{"OPENAI_API_KEY":"host-placeholder","OTHER":"keep"}\n'
      await mkdir(join(layout.remoteHome, '.claude'), { mode: 0o700 })
      await mkdir(join(layout.remoteHome, '.codex'), { mode: 0o700 })
      await writeFile(join(layout.remoteHome, '.claude/settings.json'), originalClaude)
      await writeFile(join(layout.remoteHome, '.codex/config.toml'), originalCodex)
      await writeFile(join(layout.remoteHome, '.codex/auth.json'), originalAuth)

      const claude = await exerciseReconnect(layout, 'claude')
      const codex = await exerciseReconnect(layout, 'codex')
      const installedClaude = JSON.parse(
        await readFile(join(layout.remoteHome, '.claude/settings.json'), 'utf8'),
      ) as Record<string, unknown>
      expect(installedClaude['model']).toBe('user-model')
      expect(installedClaude['env']).toMatchObject({ USER_VALUE: 'keep' })
      const installedAuth = JSON.parse(
        await readFile(join(layout.remoteHome, '.codex/auth.json'), 'utf8'),
      ) as Record<string, unknown>
      expect(Object.keys(installedAuth)).toEqual(['OPENAI_API_KEY'])
      expect(String(installedAuth['OPENAI_API_KEY'])).toMatch(/^ocbox-host-/)
      expect(installedAuth['OPENAI_API_KEY']).not.toBe('host-placeholder')

      // The command is fully detached here: no bridge or CLI process is alive. The tmux agent
      // keeps running on its own until a new laptop command attaches after the full interval.
      const disconnectedAt = Date.now()
      process.stdout.write(`AGENT_REMOTE_DISCONNECT_START seconds=${disconnectSeconds}\n`)
      await delay(disconnectSeconds * 1_000)
      const afterWait = await readState(layout.remoteHome, 'claude')
      expect(afterWait.pid).toBe(claude.pid)
      expect(afterWait.ticks).toBeGreaterThan(claude.ticks)
      const rerun = startAgent(layout, 'claude')
      const reattached = await waitFor(
        async () => {
          const state = await readState(layout.remoteHome, 'claude')
          return state.healthSuccesses > afterWait.healthSuccesses ? state : false
        },
        'five-minute rerun health',
        120_000,
      )
      expect(reattached.pid).toBe(claude.pid)
      expect(Date.now() - disconnectedAt).toBeGreaterThanOrEqual(disconnectSeconds * 1_000)
      await waitForTmuxAttachment(layout, 'claude', rerun)
      await detach(rerun, layout, 'claude')

      // Simulate unrelated user edits made while the adapters are installed.
      installedClaude['after_install'] = true
      await writeFile(
        join(layout.remoteHome, '.claude/settings.json'),
        `${JSON.stringify(installedClaude, null, 2)}\n`,
      )
      await writeFile(
        join(layout.remoteHome, '.codex/config.toml'),
        `after_install = "yes"\n${await readFile(join(layout.remoteHome, '.codex/config.toml'), 'utf8')}`,
      )
      await execute(process.execPath, [cliPath, 'agent', 'remove', '--host', 'localhost'], {
        env: layout.localEnvironment,
      })
      const restoredClaude = JSON.parse(
        await readFile(join(layout.remoteHome, '.claude/settings.json'), 'utf8'),
      ) as Record<string, unknown>
      expect(restoredClaude).toMatchObject({
        model: 'user-model',
        after_install: true,
        env: { USER_VALUE: 'keep' },
      })
      expect(restoredClaude['env']).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN')
      expect(restoredClaude['env']).not.toHaveProperty('ANTHROPIC_BASE_URL')
      const restoredCodex = parse(
        await readFile(join(layout.remoteHome, '.codex/config.toml'), 'utf8'),
      ) as Record<string, unknown>
      expect(restoredCodex).toMatchObject({
        model_provider: 'user-provider',
        after_install: 'yes',
        other: { value: 42 },
      })
      expect(restoredCodex).not.toHaveProperty('model_providers.ocbox')
      expect(await readFile(join(layout.remoteHome, '.codex/auth.json'), 'utf8')).toBe(originalAuth)
      for (const agent of ['claude', 'codex'] as const) {
        await expect(
          execute('tmux', ['has-session', '-t', `=${remoteAgentSessionName(agent, 'localhost')}`], {
            env: { ...process.env, TMUX_TMPDIR: layout.tmuxDirectory },
          }),
        ).rejects.toThrow()
      }
      process.stdout.write(
        `AGENT_REMOTE_SSH_LIVE_OK disconnect_seconds=${disconnectSeconds} claude_pid=${claude.pid} codex_pid=${codex.pid}\n`,
      )
    },
    Math.max(180_000, (disconnectSeconds + 240) * 1_000),
  )
})

function ownedSshPids(lines: readonly string[]): string[] {
  return [
    ...new Set(
      lines.flatMap((line) => {
        const first = line.split(' ')[0]
        return first !== undefined && /^\d+$/.test(first) && Number(first) > 0 ? [first] : []
      }),
    ),
  ]
}
