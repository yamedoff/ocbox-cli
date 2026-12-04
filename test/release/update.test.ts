import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { newRequestId } from '../../src/auth/errors.js'
import Update, { updateFailure } from '../../src/commands/update.js'
import { OcboxError } from '../../src/errors/index.js'
import {
  deliverDeferredSignal,
  globalPackagePrefixes,
  installedLayout,
  installReleaseTarball,
  installScriptPrefix,
  loneBackups,
  NotInstalledError,
  npmInstallCommand,
  ReplaceFailedError,
  replaceInstalledPackage,
  restoreCommand,
  sweepStaleBackups,
} from '../../src/release/install.js'
import { runUpdate as runUpdateFromRelease } from '../../src/release/update.js'
import { noteInstalledVersion, resetVersionGate } from '../../src/version/gate.js'
import { printOutdatedNotice, startStartupVersionGate } from '../../src/version/startup.js'

/**
 * `runUpdate` behind the global-prefix gate these fixtures use: every
 * `makeInstalled` install is `<prefix>/lib/node_modules/opencloudbox`, so its
 * prefix is derived from it the way `installedLayout` documents. A test that
 * wants the refusal passes `globalPrefixes` itself (an empty list is a copy
 * outside every global prefix).
 */
function runUpdate(
  options: Parameters<typeof runUpdateFromRelease>[0] = {},
): ReturnType<typeof runUpdateFromRelease> {
  const prefixes =
    options.globalPrefixes ??
    (options.packageRoot === undefined ? [] : globalPrefixesFor(options.packageRoot))
  return runUpdateFromRelease({ ...options, globalPrefixes: prefixes })
}

function globalPrefixesFor(packageRoot: string): string[] {
  const nodeModules = dirname(packageRoot)
  const parent = dirname(nodeModules)
  return [basename(parent) === 'lib' ? dirname(parent) : parent]
}

/**
 * The command resolves the running package from the checkout, which is not a
 * global npm install. Command-level tests point this at a fake install so the
 * checksum case can run; every test that installs passes `packageRoot`
 * explicitly and never reads it. `fakeRunningPackage.install` replaces the
 * npm-install-plus-swap step for the double-failure case, which needs a real
 * release download and checksum but a failing replacement.
 */
const fakeRunningPackage = vi.hoisted(() => ({
  root: '',
  install: undefined as
    | ((
        tarball: string,
        layout: { packageRoot: string; prefix: string },
        expectedVersion: string,
        environment: NodeJS.ProcessEnv,
      ) => Promise<void>)
    | undefined,
}))
vi.mock('../../src/release/install.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/release/install.js')>()
  return {
    ...actual,
    currentPackageRoot: () => fakeRunningPackage.root,
    installReleaseTarball: (...args: Parameters<typeof actual.installReleaseTarball>) =>
      fakeRunningPackage.install === undefined
        ? actual.installReleaseTarball(...args)
        : fakeRunningPackage.install(args[0], args[1], args[2], args[3] ?? process.env),
  }
})

const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm'
/**
 * Names a restore command has to survive literally: a quote, a backtick, a
 * `$(...)` substitution, a `$VAR` reference, a space and a literal `'`.
 * Windows file names forbid `"`, so only the string-level test can use the
 * full list there; the test that runs a real `/bin/sh` stays on POSIX.
 */
const hostileRestoreNames = [
  'with"quote',
  'with`tick',
  'with$(id)',
  'with$HOME',
  'with space',
  "with'apostrophe",
]

/**
 * The POSIX single-quote escaping `restoreCommand` must produce, built
 * independently of the product helper so a change to either shows up here: a
 * literal `'` is closed, escaped and reopened (`'\''`), and everything else is
 * literal.
 */
function posixQuote(value: string): string {
  return value.replaceAll("'", "'\\''")
}

const roots: string[] = []
let root: string
let release: string
let tarballName: string
let installCounter = 0

/** Runs `action` with `process.platform` reporting `platform`, then restores it. */
async function onPlatform(platform: NodeJS.Platform, action: () => Promise<void>): Promise<void> {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true })
    await action()
  } finally {
    if (descriptor === undefined) Reflect.deleteProperty(process, 'platform')
    else Object.defineProperty(process, 'platform', descriptor)
  }
}

function unixEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env }
  // A developer or CI pin must never decide which release these tests install.
  delete environment['OCBOX_VERSION']
  // Windows environment variable names are case-insensitive, but `process.env`
  // keeps the casing the OS reported: a runner's own `NPM_CONFIG_PREFIX` (the
  // windows-latest image sets one) and a planted `npm_config_prefix` would
  // both travel to the child, and npm may read either. Drop every casing so
  // the value this test plants is the only one npm sees.
  for (const name of Object.keys(environment)) {
    if (name.toLowerCase() === 'npm_config_prefix') delete environment[name]
  }
  return {
    ...environment,
    HOME: join(root, 'home'),
    npm_config_audit: 'false',
    npm_config_cache: join(root, 'npm-cache'),
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    ...extra,
  }
}

async function makeTarball(
  version: string,
  directory: string = release,
  name: string = `ocbox-${version}.tgz`,
): Promise<void> {
  const source = join(root, `fixture-${version}-${++installCounter}`)
  await mkdir(join(source, 'dist'), { recursive: true })
  await writeFile(
    join(source, 'package.json'),
    JSON.stringify({
      name: 'opencloudbox',
      version,
      bin: { ocbox: 'dist/index.js' },
      files: ['dist'],
    }),
  )
  await writeFile(
    join(source, 'dist', 'index.js'),
    `#!/usr/bin/env node\nconsole.log('${version}')\n`,
  )
  execFileSync(npmCommand, ['pack', '--pack-destination', directory], {
    cwd: source,
    stdio: 'pipe',
    shell: process.platform === 'win32',
  })
  await rename(join(directory, `opencloudbox-${version}.tgz`), join(directory, name))
  const checksum = createHash('sha256')
    .update(await readFile(join(directory, name)))
    .digest('hex')
  await writeFile(join(directory, 'SHA256SUMS'), `${checksum}  ${name}\n`)
  await writeFile(join(directory, 'LATEST'), `${version}\n`)
}

/** A `prefix/lib/node_modules/opencloudbox` path, with nothing on disk. */
function makeGlobalShaped(): { packageRoot: string; prefix: string } {
  const prefix = join(root, 'global-prefix')
  return { packageRoot: join(prefix, 'lib', 'node_modules', 'opencloudbox'), prefix }
}

async function makeInstalled(version: string): Promise<{ packageRoot: string; prefix: string }> {
  installCounter += 1
  const prefix = join(root, `prefix-${installCounter}`)
  const packageRoot = join(prefix, 'lib', 'node_modules', 'opencloudbox')
  await mkdir(join(packageRoot, 'dist'), { recursive: true })
  await writeFile(
    join(packageRoot, 'package.json'),
    JSON.stringify({ name: 'opencloudbox', version, bin: { ocbox: 'dist/index.js' } }),
  )
  await writeFile(
    join(packageRoot, 'dist', 'index.js'),
    `#!/usr/bin/env node\nconsole.log('${version}')\n`,
  )
  return { packageRoot, prefix }
}

interface Mirror {
  readonly origin: string
  readonly requests: string[]
  close(): Promise<void>
}

async function makeMirror(directory: string): Promise<Mirror> {
  const requests: string[] = []
  const server = createServer((request, response) => {
    const name = decodeURIComponent(request.url ?? '/').replace(/^\//, '')
    requests.push(`/${name}`)
    if (name === '' || name.includes('/') || name.includes('\\')) {
      response.statusCode = 404
      response.end()
      return
    }
    readFile(join(directory, name)).then(
      (body) => {
        response.statusCode = 200
        response.end(body)
      },
      () => {
        response.statusCode = 404
        response.end()
      },
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('the release mirror did not bind a TCP port')
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'ocbox-update-test-'))
  roots.push(root)
  release = join(root, 'release')
  await mkdir(release, { recursive: true })
  tarballName = 'ocbox-0.2.0.tgz'
  await makeTarball('0.2.0')
})

afterAll(async () => {
  await Promise.all(roots.map((directory) => rm(directory, { recursive: true, force: true })))
})

describe('ocbox update', () => {
  it('reports the latest release with --check without downloading it', async () => {
    const { packageRoot } = await makeInstalled('0.1.0')
    const mirror = await makeMirror(release)
    try {
      const result = await runUpdate({
        check: true,
        currentVersion: '0.1.0',
        packageRoot,
        environment: unixEnvironment({ OCBOX_RELEASE_BASE: mirror.origin }),
        fetch: globalThis.fetch,
      })

      expect(result).toEqual({
        currentVersion: '0.1.0',
        latestVersion: '0.2.0',
        updateAvailable: true,
        updated: false,
      })
      expect(mirror.requests).toEqual(['/LATEST'])
      expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
        '0.1.0',
      )
    } finally {
      await mirror.close()
    }
  })

  it('downloads, checks, installs, and replaces the installed package', async () => {
    const { packageRoot, prefix } = await makeInstalled('0.1.0')
    const mirror = await makeMirror(release)
    try {
      const result = await runUpdate({
        currentVersion: '0.1.0',
        packageRoot,
        environment: unixEnvironment({ OCBOX_RELEASE_BASE: mirror.origin }),
        fetch: globalThis.fetch,
      })

      expect(result).toEqual({
        currentVersion: '0.1.0',
        latestVersion: '0.2.0',
        updateAvailable: true,
        updated: true,
      })
      expect(mirror.requests).toEqual(['/LATEST', `/${tarballName}`, '/SHA256SUMS'])
      const installed = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
      expect(installed.version).toBe('0.2.0')
      expect(await readFile(join(packageRoot, 'dist', 'index.js'), 'utf8')).toContain('0.2.0')
      const siblings = await readdir(join(prefix, 'lib', 'node_modules'))
      expect(siblings).toEqual(['opencloudbox'])
    } finally {
      await mirror.close()
    }
  })

  it('refuses a tampered checksum and leaves the installed package alone', async () => {
    const { packageRoot } = await makeInstalled('0.1.0')
    const tampered = join(root, 'tampered-release')
    await mkdir(tampered, { recursive: true })
    for (const name of [tarballName, 'LATEST']) {
      await writeFile(join(tampered, name), await readFile(join(release, name)))
    }
    await writeFile(join(tampered, 'SHA256SUMS'), `${'0'.repeat(64)}  ${tarballName}\n`)
    const mirror = await makeMirror(tampered)
    try {
      await expect(
        runUpdate({
          currentVersion: '0.1.0',
          packageRoot,
          environment: unixEnvironment({ OCBOX_RELEASE_BASE: mirror.origin }),
          fetch: globalThis.fetch,
        }),
      ).rejects.toThrow(/checksum mismatch/i)
      expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
        '0.1.0',
      )
    } finally {
      await mirror.close()
    }
  })

  it('installs from a local release directory, the same source the install script accepts', async () => {
    const { packageRoot } = await makeInstalled('0.1.0')
    const result = await runUpdate({
      currentVersion: '0.1.0',
      packageRoot,
      environment: unixEnvironment({ OCBOX_RELEASE_BASE: release }),
    })

    expect(result.latestVersion).toBe('0.2.0')
    expect(result.updated).toBe(true)
    expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
      '0.2.0',
    )
  })

  it('rejects a pnpm global store path resolved through its symlink', async () => {
    const globalRoot = join(root, `pnpm-global-${++installCounter}`)
    const storePackage = join(
      globalRoot,
      '.pnpm',
      'opencloudbox@0.1.0',
      'node_modules',
      'opencloudbox',
    )
    await mkdir(storePackage, { recursive: true })
    await writeFile(
      join(storePackage, 'package.json'),
      JSON.stringify({ name: 'opencloudbox', version: '0.1.0' }),
    )
    const linkParent = join(globalRoot, 'node_modules')
    await mkdir(linkParent, { recursive: true })
    const link = join(linkParent, 'opencloudbox')
    await symlink(storePackage, link, 'dir')
    const resolved = await realpath(link)

    await expect(installedLayout(resolved, [globalRoot])).rejects.toThrow(
      /can only replace a global ocbox install/,
    )
  })

  it('does not replace a newer CLI with an older release', async () => {
    const { packageRoot } = await makeInstalled('0.2.0')
    const older = join(root, `release-older-${++installCounter}`)
    await mkdir(older, { recursive: true })
    await makeTarball('0.1.0', older)

    const result = await runUpdate({
      currentVersion: '0.2.0',
      packageRoot,
      environment: unixEnvironment({ OCBOX_RELEASE_BASE: older }),
    })

    expect(result.updated).toBe(false)
    expect(result.updateAvailable).toBe(false)
    expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
      '0.2.0',
    )
  })

  it('lets an explicit OCBOX_VERSION pin win over the update direction', async () => {
    const { packageRoot } = await makeInstalled('0.2.0')
    const pinned = join(root, `release-pinned-${++installCounter}`)
    await mkdir(pinned, { recursive: true })
    await makeTarball('0.1.0', pinned)

    const result = await runUpdate({
      currentVersion: '0.2.0',
      packageRoot,
      environment: unixEnvironment({
        OCBOX_RELEASE_BASE: pinned,
        OCBOX_VERSION: '0.1.0',
      }),
    })

    expect(result.latestVersion).toBe('0.1.0')
    expect(result.updated).toBe(true)
    expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
      '0.1.0',
    )
  })

  it('installs a local release whose tarball keeps the v prefix', async () => {
    const { packageRoot } = await makeInstalled('0.1.0')
    const prefixed = join(root, `release-prefixed-${++installCounter}`)
    await mkdir(prefixed, { recursive: true })
    await makeTarball('0.2.0', prefixed, 'ocbox-v0.2.0.tgz')

    const result = await runUpdate({
      currentVersion: '0.1.0',
      packageRoot,
      environment: unixEnvironment({ OCBOX_RELEASE_BASE: prefixed }),
    })

    expect(result.latestVersion).toBe('v0.2.0')
    expect(result.updated).toBe(true)
    expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
      '0.2.0',
    )
  })

  it('sweeps a stale backup left by an earlier update', async () => {
    const { packageRoot, prefix } = await makeInstalled('0.1.0')
    const stale = join(prefix, 'lib', 'node_modules', 'opencloudbox.ocbox-old-999999')
    await mkdir(stale, { recursive: true })
    await writeFile(join(stale, 'old.txt'), 'old')
    const mirror = await makeMirror(release)
    try {
      await runUpdate({
        currentVersion: '0.1.0',
        packageRoot,
        environment: unixEnvironment({ OCBOX_RELEASE_BASE: mirror.origin }),
        fetch: globalThis.fetch,
      })
      await expect(stat(stale)).rejects.toThrow()
    } finally {
      await mirror.close()
    }
  })

  it('launches npm on Windows without a shell, quoting a path that holds a space', () => {
    // The old call passed the temporary prefix and tarball through `shell: true`,
    // which handed both to cmd.exe unquoted: a path with a space split into
    // several arguments. The command is now built by hand, with each path
    // quoted, and Node starts cmd.exe directly with a verbatim argument list.
    const tarball = 'C:\\Users\\Ada Lovelace\\AppData\\Local\\Temp\\ocbox update\\ocbox-0.2.0.tgz'
    const prefix = 'C:\\Users\\Ada Lovelace\\AppData\\Local\\ocbox'
    const command = npmInstallCommand(tarball, prefix, 'win32')

    expect(command.file).toBe('cmd.exe')
    expect(command.windowsVerbatimArguments).toBe(true)
    expect(command.args).toEqual([
      '/d',
      '/s',
      '/c',
      '"npm.cmd install -g --prefix "C:\\Users\\Ada Lovelace\\AppData\\Local\\ocbox" ' +
        '"C:\\Users\\Ada Lovelace\\AppData\\Local\\Temp\\ocbox update\\ocbox-0.2.0.tgz""',
    ])
    // The command token stays bare: `cmd.exe` points a batch file's `%~dp0` at
    // the current directory when it is invoked as a quoted bare name, so
    // `"npm.cmd"` made npm resolve its own entry module against the caller's
    // working directory. The line opens with the quote pair `cmd /s` strips,
    // then the unquoted token.
    const line = command.args[3] as string
    expect(line.startsWith('"npm.cmd ')).toBe(true)
    // Both paths stay one quoted element of the cmd.exe line, so a space in
    // either cannot split an argument.
    expect(line.match(/"[^"]*Ada Lovelace[^"]*"/g)).toHaveLength(2)
    // The launch never asks for a shell of its own.
    expect(Object.keys(command)).not.toContain('shell')
  })

  it('refuses an install path holding a cmd.exe metacharacter', () => {
    // Nothing untrusted may reach cmd.exe: an argument with one of its control
    // characters refuses instead of being quoted into the command line.
    expect(() =>
      npmInstallCommand('C:\\Temp\\a&b\\ocbox-0.2.0.tgz', 'C:\\Temp\\prefix', 'win32'),
    ).toThrow(/shell metacharacters/)
    // A path with a space is quoted, not refused.
    expect(
      npmInstallCommand('C:\\Temp\\a b\\ocbox-0.2.0.tgz', 'C:\\Temp\\prefix', 'win32').args[3],
    ).toContain('"C:\\Temp\\a b\\ocbox-0.2.0.tgz"')
  })

  it('runs npm directly on POSIX, with no shell and the paths as plain argv', () => {
    const command = npmInstallCommand('/tmp/a b/ocbox-0.2.0.tgz', '/tmp/a b/prefix', 'linux')
    expect(command).toEqual({
      file: 'npm',
      args: ['install', '-g', '--prefix', '/tmp/a b/prefix', '/tmp/a b/ocbox-0.2.0.tgz'],
    })
  })

  it('installs a release into a prefix whose path holds a space', async () => {
    // The Windows command above is asserted, not run; this test runs the same
    // path shape for real on the host executing the suite: the package lives
    // under a directory with a space, so both the temporary prefix npm is given
    // and the tarball path contain one, and npm must receive each as a single
    // argument.
    installCounter += 1
    const prefix = join(root, `prefix with space ${installCounter}`)
    const packageRoot = join(prefix, 'lib', 'node_modules', 'opencloudbox')
    await mkdir(join(packageRoot, 'dist'), { recursive: true })
    await writeFile(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: 'opencloudbox', version: '0.1.0', bin: { ocbox: 'dist/index.js' } }),
    )
    await writeFile(
      join(packageRoot, 'dist', 'index.js'),
      "#!/usr/bin/env node\nconsole.log('0.1.0')\n",
    )
    const mirror = await makeMirror(release)
    try {
      const result = await runUpdate({
        currentVersion: '0.1.0',
        packageRoot,
        environment: unixEnvironment({ OCBOX_RELEASE_BASE: mirror.origin }),
        fetch: globalThis.fetch,
        globalPrefixes: [prefix],
      })
      expect(result.updated).toBe(true)
      expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
        '0.2.0',
      )
    } finally {
      await mirror.close()
    }
  })

  it('reports a local npm failure as INTERNAL with a bounded stderr tail', async () => {
    const { prefix } = await makeInstalled('0.1.0')
    const bin = join(root, `fake-npm-${++installCounter}`)
    await mkdir(bin, { recursive: true })
    if (process.platform === 'win32') {
      // The updater runs npm.cmd on Windows; a POSIX `npm` script would be
      // ignored and the real npm would report a missing tarball instead.
      await writeFile(
        join(bin, 'npm.cmd'),
        '@echo off\r\necho npm ERR! code E404 1>&2\r\necho token=supersecret 1>&2\r\nexit /b 1\r\n',
      )
    } else {
      const fakeNpm = join(bin, 'npm')
      await writeFile(
        fakeNpm,
        '#!/bin/sh\necho "npm ERR! code E404" >&2\necho "token=supersecret" >&2\nexit 1\n',
      )
      await chmod(fakeNpm, 0o755)
    }
    const environment = unixEnvironment({
      PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}`,
    })

    const error = await installReleaseTarball(
      join(root, 'unused.tgz'),
      { packageRoot: join(prefix, 'lib', 'node_modules', 'opencloudbox'), prefix },
      '0.2.0',
      environment,
    ).catch((failure: unknown) => failure)

    expect(error).toBeInstanceOf(OcboxError)
    expect((error as OcboxError).code).toBe('INTERNAL')
    expect((error as OcboxError).message).toContain('npm ERR! code E404')
    expect((error as OcboxError).message).not.toContain('supersecret')
  })

  it('says the disk is full on npm ENOSPC and that the installed copy was not changed', async () => {
    const { packageRoot, prefix } = await makeInstalled('0.1.0')
    const bin = join(root, `fake-npm-enospc-${++installCounter}`)
    await mkdir(bin, { recursive: true })
    const body = 'npm error code ENOSPC\nnpm error nospc ENOSPC: no space left on device\n'
    if (process.platform === 'win32') {
      await writeFile(
        join(bin, 'npm.cmd'),
        `@echo off\r\n${body
          .split('\n')
          .filter(Boolean)
          .map((line) => `echo ${line} 1>&2`)
          .join('\r\n')}\r\nexit /b 1\r\n`,
      )
    } else {
      const fakeNpm = join(bin, 'npm')
      await writeFile(
        fakeNpm,
        `#!/bin/sh\n${body
          .split('\n')
          .filter(Boolean)
          .map((line) => `echo '${line}' >&2`)
          .join('\n')}\nexit 1\n`,
      )
      await chmod(fakeNpm, 0o755)
    }
    const environment = unixEnvironment({
      PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}`,
    })

    const error = await installReleaseTarball(
      join(root, 'unused.tgz'),
      { packageRoot, prefix },
      '0.2.0',
      environment,
    ).catch((failure: unknown) => failure)

    expect(error).toBeInstanceOf(OcboxError)
    expect((error as OcboxError).message).toContain('The disk is full')
    expect((error as OcboxError).message).toContain('installed copy was not changed')
    // The installed copy really is the old one: the fake npm never installs.
    expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
      '0.1.0',
    )
  })

  it('reports an unreachable release source as a typed failure', async () => {
    const { packageRoot } = await makeInstalled('0.1.0')
    const error = await runUpdate({
      currentVersion: '0.1.0',
      packageRoot,
      environment: unixEnvironment({ OCBOX_RELEASE_BASE: 'https://release.example.test' }),
      fetch: vi.fn(async () => {
        throw new TypeError('fetch failed')
      }),
    }).catch((failure: unknown) => failure)

    expect(error).toBeInstanceOf(OcboxError)
    expect((error as OcboxError).code).toBe('PROVIDER_UNAVAILABLE')
    expect((error as OcboxError).message).toBe('Could not reach the release source.')
  })

  it('does not inherit a developer OCBOX_VERSION pin', async () => {
    const previous = process.env['OCBOX_VERSION']
    process.env['OCBOX_VERSION'] = '9.9.9'
    try {
      const { packageRoot } = await makeInstalled('0.1.0')
      const mirror = await makeMirror(release)
      try {
        const result = await runUpdate({
          check: true,
          currentVersion: '0.1.0',
          packageRoot,
          environment: unixEnvironment({ OCBOX_RELEASE_BASE: mirror.origin }),
          fetch: globalThis.fetch,
        })
        expect(result.latestVersion).toBe('0.2.0')
      } finally {
        await mirror.close()
      }
    } finally {
      if (previous === undefined) delete process.env['OCBOX_VERSION']
      else process.env['OCBOX_VERSION'] = previous
    }
  })

  it('refuses a planted project-local node_modules copy and leaves it untouched', async () => {
    // A project that depends on opencloudbox: `<project>/node_modules/
    // opencloudbox`. It looks exactly like a global layout except for one
    // thing, the prefix it sits under is not a global one.
    installCounter += 1
    const project = join(root, `project-${installCounter}`)
    const packageRoot = join(project, 'node_modules', 'opencloudbox')
    await mkdir(join(packageRoot, 'dist'), { recursive: true })
    await writeFile(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: 'opencloudbox', version: '0.1.0', bin: { ocbox: 'dist/index.js' } }),
    )
    await writeFile(
      join(packageRoot, 'dist', 'index.js'),
      "#!/usr/bin/env node\nconsole.log('0.1.0')\n",
    )
    const before = {
      manifest: await readFile(join(packageRoot, 'package.json'), 'utf8'),
      entry: await readFile(join(packageRoot, 'dist', 'index.js'), 'utf8'),
      names: (await readdir(project)).sort(),
    }
    const mirror = await makeMirror(release)
    try {
      let installs = 0
      const error = await runUpdate({
        currentVersion: '0.1.0',
        packageRoot,
        environment: unixEnvironment({ OCBOX_RELEASE_BASE: mirror.origin }),
        fetch: globalThis.fetch,
        // The real gate: no global prefix names this project's node_modules.
        globalPrefixes: [join(root, `prefix-${++installCounter}`)],
        installTarball: async () => {
          installs += 1
        },
      }).catch((failure: unknown) => failure)

      expect(error).toBeInstanceOf(NotInstalledError)
      expect((error as NotInstalledError).reason).toBe('project-local')
      expect((error as NotInstalledError).latestVersion).toBe('0.2.0')
      expect(installs).toBe(0)
      // Nothing was downloaded, npm never ran, and the project's copy and its
      // directory listing are byte-for-byte what they were.
      expect(mirror.requests).toEqual(['/LATEST'])
      expect(await readFile(join(packageRoot, 'package.json'), 'utf8')).toBe(before.manifest)
      expect(await readFile(join(packageRoot, 'dist', 'index.js'), 'utf8')).toBe(before.entry)
      expect((await readdir(project)).sort()).toEqual(before.names)

      const mapped = updateFailure(error) as OcboxError
      expect(mapped.code).toBe('CONFIG_INVALID')
      expect(mapped.message).toContain('never replaces a project-local copy')
      // The package is not on the npm registry, so the step names the release
      // tarball; a mirror source cannot build one, so it points at the README.
      expect(mapped.details?.['nextStep']).toBe(
        "Update the project's dependency instead: point it at the release tarball (see the " +
          'Install section of the ocbox-cli README; the latest release is 0.2.0).',
      )
    } finally {
      await mirror.close()
    }
  })

  it('names the exact release tarball a project should install from GitHub', async () => {
    // With the canonical GitHub source, the refusal can name the very tarball
    // this run would have installed, version and file name included.
    installCounter += 1
    const project = join(root, `project-github-${installCounter}`)
    const packageRoot = join(project, 'node_modules', 'opencloudbox')
    await mkdir(join(packageRoot, 'dist'), { recursive: true })
    await writeFile(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: 'opencloudbox', version: '0.1.0' }),
    )
    const environment = unixEnvironment()
    delete environment['OCBOX_RELEASE_BASE']
    const tag = 'v0.2.0'
    const fetch = vi.fn(async (input: string | URL | Request) => {
      // The canonical base asks GitHub for the latest release; a tag URL would
      // not, so this pins what latestReleaseVersion returns.
      expect(String(input)).toBe('https://api.github.com/repos/yamedoff/ocbox-cli/releases/latest')
      return new Response(JSON.stringify({ tag_name: tag }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const error = await runUpdateFromRelease({
      currentVersion: '0.1.0',
      packageRoot,
      environment,
      fetch,
      globalPrefixes: [join(root, `prefix-${++installCounter}`)],
    }).catch((failure: unknown) => failure)

    expect(error).toBeInstanceOf(NotInstalledError)
    expect((error as NotInstalledError).reason).toBe('project-local')
    const mapped = updateFailure(error) as OcboxError
    expect(mapped.details?.['nextStep']).toBe(
      "Update the project's dependency instead: npm install " +
        'https://github.com/yamedoff/ocbox-cli/releases/download/v0.2.0/ocbox-0.2.0.tgz',
    )
  })

  it('replaces an install that lives under a configured global prefix', async () => {
    const { packageRoot, prefix } = await makeInstalled('0.1.0')
    const mirror = await makeMirror(release)
    try {
      const result = await runUpdate({
        currentVersion: '0.1.0',
        packageRoot,
        environment: unixEnvironment({ OCBOX_RELEASE_BASE: mirror.origin }),
        fetch: globalThis.fetch,
        globalPrefixes: [prefix],
      })
      expect(result.updated).toBe(true)
      expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
        '0.2.0',
      )
    } finally {
      await mirror.close()
    }
  })

  it('reads the global prefixes from the install script and npm prefix -g', async () => {
    // The install script prefix is derived from HOME (or LOCALAPPDATA on
    // Windows), exactly as the scripts expand them.
    const home = join(root, `home-${++installCounter}`)
    if (process.platform === 'win32') {
      expect(installScriptPrefix({ LOCALAPPDATA: home })).toBe(join(home, 'ocbox'))
      expect(installScriptPrefix({})).toBeUndefined()
    } else {
      expect(installScriptPrefix({ HOME: home })).toBe(join(home, '.ocbox'))
      expect(installScriptPrefix({})).toBe(join(homedir(), '.ocbox'))
    }
    // `npm prefix -g` honours npm_config_prefix, which is how a test (and a
    // user) points npm at a prefix without touching the real one.
    const fakeGlobal = join(root, `npm-global-${++installCounter}`)
    const prefixes = await globalPackagePrefixes(unixEnvironment({ npm_config_prefix: fakeGlobal }))
    expect(prefixes).toEqual([installScriptPrefix(unixEnvironment()), fakeGlobal])
  })

  it('rejects a package directory outside every global prefix', async () => {
    const { packageRoot, prefix } = await makeInstalled('0.1.0')
    // The layout is a node_modules/opencloudbox one, but not under a global
    // prefix, so it is refused as a project's own copy.
    await expect(installedLayout(packageRoot, [join(root, 'unrelated-prefix')])).rejects.toThrow(
      NotInstalledError,
    )
    await expect(installedLayout(packageRoot, [prefix])).resolves.toEqual({ packageRoot, prefix })
  })

  it('accepts the install script prefix and npm prefix -g as global layouts', async () => {
    const home = join(root, `script-home-${++installCounter}`)
    const scriptPrefix = join(home, '.ocbox')
    const scriptRoot = join(scriptPrefix, 'lib', 'node_modules', 'opencloudbox')
    await mkdir(scriptRoot, { recursive: true })
    expect(await installedLayout(scriptRoot, [scriptPrefix])).toEqual({
      packageRoot: scriptRoot,
      prefix: scriptPrefix,
    })
    // A Windows npm -g layout puts the package directly under the prefix.
    const windowsPrefix = join(root, `win-prefix-${installCounter}`)
    const windowsRoot = join(windowsPrefix, 'node_modules', 'opencloudbox')
    await mkdir(windowsRoot, { recursive: true })
    expect(await installedLayout(windowsRoot, [windowsPrefix])).toEqual({
      packageRoot: windowsRoot,
      prefix: windowsPrefix,
    })
    const { packageRoot, prefix } = await makeInstalled('0.1.0')
    expect(await installedLayout(packageRoot, [prefix])).toEqual({ packageRoot, prefix })
  })

  it('matches a prefix that reaches the install through a symlink', async () => {
    // npm's prefix can be a symlink (a Homebrew Cellar path); the running
    // package root resolves through it, and the gate must still match.
    const realPrefix = join(root, `real-prefix-${++installCounter}`)
    const packageRoot = join(realPrefix, 'lib', 'node_modules', 'opencloudbox')
    await mkdir(packageRoot, { recursive: true })
    const linkedPrefix = join(root, `linked-prefix-${installCounter}`)
    await symlink(realPrefix, linkedPrefix, 'dir')
    expect(await installedLayout(packageRoot, [linkedPrefix])).toEqual({
      packageRoot,
      prefix: linkedPrefix,
    })
  })

  it('names the way out, in the words the README Install section uses', async () => {
    await expect(installedLayout(join(root, 'checkout', 'opencloudbox'))).rejects.toThrow(
      NotInstalledError,
    )
    const mapped = updateFailure(new NotInstalledError())
    expect(mapped).toBeInstanceOf(OcboxError)
    expect((mapped as OcboxError).code).toBe('CONFIG_INVALID')
    expect((mapped as OcboxError).message).toContain('global ocbox install')
    // The next step is held to the README itself: whatever install command
    // the Install section leads with is the command the refusal gives, so the
    // two cannot drift apart when either side changes.
    const readme = await readFile(new URL('../../README.md', import.meta.url), 'utf8')
    const installHeading = readme.indexOf('## Install')
    const updateHeading = readme.indexOf('## Update')
    expect(installHeading).toBeGreaterThanOrEqual(0)
    expect(updateHeading).toBeGreaterThan(installHeading)
    const installSection = readme.slice(installHeading, updateHeading)
    const installCommand = installSection
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(
        (line) =>
          /^(?:curl|wget)\b/.test(line) ||
          /^irm\b/i.test(line) ||
          /^npm\s+(?:i|install)\s+(?:-g|--global)\b/.test(line) ||
          /^OCBOX_RELEASE_BASE=/.test(line),
      )
    expect(installCommand).toBeDefined()
    const nextStep = (mapped as OcboxError).details?.['nextStep']
    expect(typeof nextStep).toBe('string')
    expect(nextStep).toContain(installCommand as string)
    expect(nextStep).toContain('README')
    expect(nextStep).toContain('Install section')
    expect(nextStep).toContain('ocbox update')
  })

  it('keeps the old install when only the swap-in rename fails', async () => {
    const { packageRoot } = await makeInstalled('0.1.0')
    const replacement = join(root, `staged-only-swap-${++installCounter}`)
    await mkdir(join(replacement, 'dist'), { recursive: true })
    await writeFile(
      join(replacement, 'package.json'),
      JSON.stringify({ name: 'opencloudbox', version: '0.2.0' }),
    )
    const renames: string[] = []
    const error = await replaceInstalledPackage(packageRoot, replacement, async (from, to) => {
      renames.push(`${from} -> ${to}`)
      // The second rename is the swap-in; the third is the rollback and works.
      if (renames.length === 2) throw new Error('EPERM: swap-in denied')
      await rename(from, to)
    }).catch((failure: unknown) => failure)

    // The original error is rethrown, not a ReplaceFailedError: the rollback
    // put the old install back exactly where it was.
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(ReplaceFailedError)
    expect((error as Error).message).toContain('EPERM')
    expect(renames).toHaveLength(3)
    const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
    expect(manifest.version).toBe('0.1.0')
    const siblings = await readdir(join(packageRoot, '..'))
    expect(siblings).toEqual(['opencloudbox'])
  })

  it('names the backup and keeps it when the swap-in and the rollback both fail', async () => {
    const { packageRoot } = await makeInstalled('0.1.0')
    const replacement = join(root, `staged-double-swap-${++installCounter}`)
    await mkdir(join(replacement, 'dist'), { recursive: true })
    await writeFile(
      join(replacement, 'package.json'),
      JSON.stringify({ name: 'opencloudbox', version: '0.2.0' }),
    )
    let calls = 0
    const error = await replaceInstalledPackage(packageRoot, replacement, async (from, to) => {
      calls += 1
      if (calls >= 2) throw new Error('EPERM: denied')
      await rename(from, to)
    }).catch((failure: unknown) => failure)

    expect(error).toBeInstanceOf(ReplaceFailedError)
    const failed = error as ReplaceFailedError
    const backup = `${packageRoot}.ocbox-old-${process.pid}`
    expect(failed.backupPath).toBe(backup)
    expect(failed.targetPath).toBe(packageRoot)
    // The message says ocbox is no longer installed at the target and names
    // the backup and the exact rename that restores it.
    expect(failed.message).toContain(`ocbox is no longer installed at ${packageRoot}`)
    expect(failed.message).toContain(backup)
    expect(failed.message).toContain(restoreCommand(backup, packageRoot))
    // The backup is kept, and it still holds the old install.
    expect(JSON.parse(await readFile(join(backup, 'package.json'), 'utf8')).version).toBe('0.1.0')
    await expect(stat(packageRoot)).rejects.toThrow()
    // A later sweep must not delete the only remaining copy.
    await sweepStaleBackups(packageRoot)
    expect(JSON.parse(await readFile(join(backup, 'package.json'), 'utf8')).version).toBe('0.1.0')
  })

  it('finishes the swap when SIGINT arrives mid-rename, then delivers it on request', async () => {
    const { packageRoot } = await makeInstalled('0.1.0')
    const replacement = join(root, `staged-signal-${++installCounter}`)
    await mkdir(join(replacement, 'dist'), { recursive: true })
    await writeFile(
      join(replacement, 'package.json'),
      JSON.stringify({ name: 'opencloudbox', version: '0.2.0' }),
    )
    const delivered: NodeJS.Signals[] = []
    let calls = 0
    await replaceInstalledPackage(
      packageRoot,
      replacement,
      async (from, to) => {
        calls += 1
        // The first rename (move-aside) is where a real Ctrl-C typically
        // lands; the process must not exit here.
        if (calls === 1) process.emit('SIGINT', 'SIGINT')
        await rename(from, to)
      },
      (signal) => delivered.push(signal),
    )
    // The swap completed and the signal is queued, not delivered: the caller
    // still has its cleanup and its result line to write.
    expect(calls).toBe(2)
    expect(delivered).toEqual([])
    expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
      '0.2.0',
    )
    await expect(stat(`${packageRoot}.ocbox-old-${process.pid}`)).rejects.toThrow()
    // Once the caller says it is done, the signal is handed back once.
    deliverDeferredSignal()
    expect(delivered).toEqual(['SIGINT'])
    deliverDeferredSignal()
    expect(delivered).toEqual(['SIGINT'])
  })

  it('queues only the first of several signals after the swap', async () => {
    const { packageRoot } = await makeInstalled('0.1.0')
    const replacement = join(root, `staged-signal-many-${++installCounter}`)
    await mkdir(join(replacement, 'dist'), { recursive: true })
    await writeFile(
      join(replacement, 'package.json'),
      JSON.stringify({ name: 'opencloudbox', version: '0.2.0' }),
    )
    const delivered: NodeJS.Signals[] = []
    await replaceInstalledPackage(
      packageRoot,
      replacement,
      async (from, to) => {
        if (from === packageRoot) {
          process.emit('SIGTERM', 'SIGTERM')
          process.emit('SIGINT', 'SIGINT')
          process.emit('SIGTERM', 'SIGTERM')
        }
        await rename(from, to)
      },
      (signal) => delivered.push(signal),
    )
    expect(delivered).toEqual([])
    deliverDeferredSignal()
    expect(delivered).toEqual(['SIGTERM'])
    expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
      '0.2.0',
    )
  })

  it('withholds a deferred signal when the rollback failed, so the restore line survives', async () => {
    const { packageRoot } = await makeInstalled('0.1.0')
    const replacement = join(root, `staged-signal-double-${++installCounter}`)
    await mkdir(join(replacement, 'dist'), { recursive: true })
    await writeFile(
      join(replacement, 'package.json'),
      JSON.stringify({ name: 'opencloudbox', version: '0.2.0' }),
    )
    const delivered: NodeJS.Signals[] = []
    let calls = 0
    const error = await replaceInstalledPackage(
      packageRoot,
      replacement,
      async (from, to) => {
        calls += 1
        if (to === packageRoot) {
          // Ctrl-C right as the swap-in is denied, then the rollback fails too.
          process.emit('SIGINT', 'SIGINT')
          throw new Error('EPERM: denied')
        }
        await rename(from, to)
      },
      (signal) => delivered.push(signal),
    ).catch((failure: unknown) => failure)

    expect(error).toBeInstanceOf(ReplaceFailedError)
    // Exiting here would lose the backup path; the command prints it instead.
    expect(delivered).toEqual([])
    expect(calls).toBe(3)
  })

  it('keeps a backup it cannot safely delete when the target is missing before the move', async () => {
    // A crashed run can leave `<target>.ocbox-old-<pid>` as the only copy. The
    // pre-move cleanup must check the target before deleting that backup.
    const { packageRoot } = await makeInstalled('0.1.0')
    const replacement = join(root, `staged-guard-${++installCounter}`)
    await mkdir(join(replacement, 'dist'), { recursive: true })
    await writeFile(
      join(replacement, 'package.json'),
      JSON.stringify({ name: 'opencloudbox', version: '0.2.0' }),
    )
    const backup = `${packageRoot}.ocbox-old-${process.pid}`
    await mkdir(backup, { recursive: true })
    await writeFile(join(backup, 'package.json'), JSON.stringify({ version: '0.0.9' }))
    // The target vanished after the backup was made: removing the old install
    // is exactly what happened, and renaming a missing target fails.
    await rm(packageRoot, { recursive: true, force: true })

    const error = await replaceInstalledPackage(packageRoot, replacement).catch(
      (failure: unknown) => failure,
    )

    expect(error).toBeInstanceOf(Error)
    // The last copy is still there, untouched by the pre-move cleanup.
    expect(JSON.parse(await readFile(join(backup, 'package.json'), 'utf8')).version).toBe('0.0.9')
  })

  it('removes the temporary prefix before a deferred signal is delivered', async () => {
    // The swap is nested inside `installReleaseTarball`, whose `finally`
    // deletes the temporary prefix. A signal deferred by the swap must not fire
    // until that cleanup is done, or a killed update leaves the prefix behind.
    const { packageRoot, prefix } = await makeInstalled('0.1.0')
    const delivered: NodeJS.Signals[] = []
    let leftoversAtDelivery: string[] | undefined
    await installReleaseTarball(
      join(release, tarballName),
      { packageRoot, prefix },
      '0.2.0',
      unixEnvironment(),
      {
        renamePackage: async (from, to) => {
          if (from === packageRoot) process.emit('SIGINT', 'SIGINT')
          await rename(from, to)
        },
        deliverSignal: (signal) => {
          // Synchronous on purpose: this reads the directory exactly when the
          // signal would have ended the process.
          leftoversAtDelivery = readdirSync(prefix).filter((name) =>
            name.startsWith('.ocbox-update-'),
          )
          delivered.push(signal)
        },
      },
    )

    // The install resolved and the signal is queued, not delivered, so the
    // temporary prefix could be cleaned up first.
    expect(delivered).toEqual([])
    expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
      '0.2.0',
    )
    deliverDeferredSignal()
    expect(delivered).toEqual(['SIGINT'])
    // At the moment the signal was delivered, the prefix was gone.
    expect(leftoversAtDelivery).toEqual([])
  })

  it('reports the lone backup and its restore line at startup of ocbox update', async () => {
    const { packageRoot } = await makeInstalled('0.1.0')
    // A killed swap: the backup holds the old install and the target is gone.
    const backup = `${packageRoot}.ocbox-old-${process.pid}`
    await rename(packageRoot, backup)
    fakeRunningPackage.root = packageRoot
    const savedHome = process.env['HOME']
    const savedLocalAppData = process.env['LOCALAPPDATA']
    process.env['HOME'] = join(root, `lonely-home-${++installCounter}`)
    delete process.env['LOCALAPPDATA']
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    try {
      // `--check` never installs, so the run reaches only the startup notice
      // and the release check.
      await Update.run(['--check'], { root: process.cwd() })
      const stderr = stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
      expect(stderr).toContain(`An interrupted update left the previous copy at ${backup}`)
      expect(stderr).toContain(`Restore it with: ${restoreCommand(backup, packageRoot)}`)
    } finally {
      stderrSpy.mockRestore()
      stdoutSpy.mockRestore()
      fakeRunningPackage.root = ''
      await rename(backup, packageRoot)
      if (savedHome === undefined) delete process.env['HOME']
      else process.env['HOME'] = savedHome
      if (savedLocalAppData === undefined) delete process.env['LOCALAPPDATA']
      else process.env['LOCALAPPDATA'] = savedLocalAppData
    }
  })

  it('reports a lone backup that sits beside the install script prefix', async () => {
    const home = join(root, `lonely-home-${++installCounter}`)
    const prefix = join(home, '.ocbox')
    const target = join(prefix, 'lib', 'node_modules', 'opencloudbox')
    const backup = `${target}.ocbox-old-4242`
    await mkdir(backup, { recursive: true })
    await writeFile(join(backup, 'package.json'), JSON.stringify({ version: '0.1.0' }))
    expect(await loneBackups(target)).toEqual([backup])
    // A healthy target means the backup is a leftover, not the last copy.
    await mkdir(join(target, 'dist'), { recursive: true })
    expect(await loneBackups(target)).toEqual([])
  })

  it('scans the Windows install-script prefix when the platform is win32', async () => {
    // On Windows the install script lives in `%LOCALAPPDATA%\ocbox` and npm
    // puts the package straight into `<prefix>\node_modules\opencloudbox`, so
    // a backup left by an interrupted run is beside THAT directory, not under
    // `lib`. The scan is the one the command runs at startup: losing it means
    // a Windows user with a leftover backup is never told the old copy is
    // there. Forced here so the branch is exercised on Linux CI too.
    const localAppData = join(root, `win-script-localappdata-${++installCounter}`)
    const prefix = join(localAppData, 'ocbox')
    const target = join(prefix, 'node_modules', 'opencloudbox')
    const backup = `${target}.ocbox-old-4242`
    await mkdir(backup, { recursive: true })
    await writeFile(join(backup, 'package.json'), JSON.stringify({ version: '0.1.0' }))
    const environment = { LOCALAPPDATA: localAppData }
    await onPlatform('win32', async () => {
      // The install-script prefix is the Windows one, and it is the only
      // prefix the scan sees when npm is not asked (`--check`).
      expect(installScriptPrefix(environment)).toBe(prefix)
      expect(await globalPackagePrefixes(environment, { includeNpmPrefix: false })).toEqual([
        prefix,
      ])
      expect(await loneBackups(target)).toEqual([backup])
    })
  })

  it('sweeps a stale backup beside a healthy install but never a lone backup', async () => {
    const { packageRoot } = await makeInstalled('0.1.0')
    const stale = `${packageRoot}.ocbox-old-999999`
    await mkdir(stale, { recursive: true })
    await sweepStaleBackups(packageRoot)
    await expect(stat(stale)).rejects.toThrow()

    // With no package directory at all, every backup is the last copy.
    const lone = join(root, `lone-prefix-${++installCounter}`)
    const loneTarget = join(lone, 'lib', 'node_modules', 'opencloudbox')
    const loneBackup = `${loneTarget}.ocbox-old-999999`
    await mkdir(loneBackup, { recursive: true })
    await writeFile(join(loneBackup, 'package.json'), JSON.stringify({ version: '0.1.0' }))
    await sweepStaleBackups(loneTarget)
    expect(JSON.parse(await readFile(join(loneBackup, 'package.json'), 'utf8')).version).toBe(
      '0.1.0',
    )
  })

  it('keeps the npm failure code readable and still redacts the rest of stderr', async () => {
    const { prefix } = await makeInstalled('0.1.0')
    const bin = join(root, `fake-npm-code-${++installCounter}`)
    await mkdir(bin, { recursive: true })
    const body =
      'npm error code ENOTCACHED\n' +
      "npm error request to https://registry.npmjs.org/opencloudbox failed: cache mode is 'only-if-cached' but no cached response is available.\n" +
      'npm error command failed with token=supersecret\n'
    if (process.platform === 'win32') {
      await writeFile(
        join(bin, 'npm.cmd'),
        `@echo off\r\n${body
          .split('\n')
          .filter(Boolean)
          .map((line) => `echo ${line} 1>&2`)
          .join('\r\n')}\r\nexit /b 1\r\n`,
      )
    } else {
      const fakeNpm = join(bin, 'npm')
      await writeFile(
        fakeNpm,
        `#!/bin/sh\n${body
          .split('\n')
          .filter(Boolean)
          .map((line) => `echo '${line.replaceAll("'", "'\\''")}' >&2`)
          .join('\n')}\nexit 1\n`,
      )
      await chmod(fakeNpm, 0o755)
    }
    const environment = unixEnvironment({
      PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}`,
    })

    const error = await installReleaseTarball(
      join(root, 'unused.tgz'),
      { packageRoot: join(prefix, 'lib', 'node_modules', 'opencloudbox'), prefix },
      '0.2.0',
      environment,
    ).catch((failure: unknown) => failure)

    expect(error).toBeInstanceOf(OcboxError)
    // The code survives even though the tail is cut short or redacted away.
    expect((error as OcboxError).message).toContain('npm reported ENOTCACHED')
    expect((error as OcboxError).message).not.toContain('supersecret')
  })

  // A real shell and its file naming: Windows has neither `/bin/sh` nor a
  // legal `"` in a file name, so the POSIX command is run only where a POSIX
  // shell exists. The command string itself is still asserted on every
  // platform by the test below, and `restoreCommand(..., 'win32')` is held to
  // the PowerShell form on every platform too.
  it.skipIf(process.platform === 'win32')(
    'quotes a POSIX restore path so a copy-paste in sh restores it literally',
    async () => {
      // Each name holds what an unquoted (or double-quoted) `mv` would break
      // on. The printed command is run in a real `/bin/sh` and must move the
      // directory to exactly that name, with nothing expanded on the way.
      for (const name of hostileRestoreNames) {
        const directory = join(root, `restore-quote-${++installCounter}`)
        const backup = join(directory, `${name}-backup`)
        const target = join(directory, `${name}-target`)
        await mkdir(backup, { recursive: true })
        await writeFile(join(backup, 'marker'), name)
        const command = restoreCommand(backup, target)
        // POSIX form is single-quoted with '\'' escaping, never double quotes
        // around the path.
        expect(command).toBe(`mv '${posixQuote(backup)}' '${posixQuote(target)}'`)
        expect(command.startsWith("mv '")).toBe(true)
        execFileSync('/bin/sh', ['-c', command], { stdio: 'pipe' })
        // The restore landed at exactly the target path, and the backup is gone.
        expect(await readFile(join(target, 'marker'), 'utf8')).toBe(name)
        await expect(stat(backup)).rejects.toThrow()
        // No substitution ran: no `id` output or expanded HOME turned up in the
        // directory listing, and the two names are the only entries.
        expect((await readdir(directory)).sort()).toEqual([`${name}-target`])
      }
    },
  )

  it('quotes a POSIX restore path on every platform, without running a shell', () => {
    // The string half of the case above, kept off the skip: a path holding a
    // quote, a backtick, `$(...)`, `$VAR` or a space is single-quoted with
    // `'\''` escaping, never left bare and never double-quoted. This runs on
    // Windows too, where the POSIX shell that would execute it does not exist.
    for (const name of hostileRestoreNames) {
      const backup = `/opt/ocbox/${name}-backup`
      const target = `/opt/ocbox/${name}-target`
      const command = restoreCommand(backup, target, 'linux')
      expect(command).toBe(`mv '${posixQuote(backup)}' '${posixQuote(target)}'`)
      expect(command.startsWith("mv '")).toBe(true)
    }
  })

  it('prints a PowerShell restore as a single-quoted -LiteralPath command', () => {
    // A string-level check of the Windows form: single-quoted literals are
    // what keep `$`, backticks and `"` literal, `''` is the escape for one
    // quote, and `-LiteralPath` keeps `[`/`]` from wildcard expansion.
    const backup = "C:\\Users\\Ada O'Brien\\opencloudbox.ocbox-old-42"
    const target = "C:\\Users\\Ada O'Brien\\opencloudbox"
    const command = restoreCommand(backup, target, 'win32')
    expect(command).toBe(
      "Move-Item -LiteralPath 'C:\\Users\\Ada O''Brien\\opencloudbox.ocbox-old-42' " +
        "'C:\\Users\\Ada O''Brien\\opencloudbox'",
    )
    expect(command).not.toContain('"')
    // A metacharacter-heavy path stays inside one pair of single quotes.
    const dollars = restoreCommand('C:\\a $HOME `id` "q"\\b', 'C:\\c', 'win32')
    expect(dollars).toBe("Move-Item -LiteralPath 'C:\\a $HOME `id` \"q\"\\b' 'C:\\c'")
  })

  it('maps the double-failure restore command into the command error without paths', () => {
    const backup = join(root, 'prefix', 'lib', 'node_modules', 'opencloudbox.ocbox-old-4242')
    const target = join(root, 'prefix', 'lib', 'node_modules', 'opencloudbox')
    const mapped = updateFailure(new ReplaceFailedError(backup, target))
    expect(mapped).toBeInstanceOf(OcboxError)
    // The typed error stays path-free; the human restore command is printed
    // beside it by the command.
    expect((mapped as OcboxError).message).not.toContain(backup)
    expect((mapped as OcboxError).details?.['backupName']).toBe('opencloudbox.ocbox-old-4242')
  })

  it('leaves an unrelated failure untouched', () => {
    const original = new OcboxError({
      code: 'PROVIDER_UNAVAILABLE',
      message: 'Could not reach the release source.',
      requestId: newRequestId(),
    })
    expect(updateFailure(original)).toBe(original)
  })

  it('reports a missing GitHub release as a typed not-published failure', async () => {
    const { packageRoot } = await makeInstalled('0.1.0')
    const environment = unixEnvironment()
    delete environment['OCBOX_RELEASE_BASE']
    delete environment['OCBOX_VERSION']

    const error = await runUpdate({
      check: true,
      currentVersion: '0.1.0',
      packageRoot,
      environment,
      fetch: vi.fn(
        async () =>
          new Response(JSON.stringify({ message: 'Not Found' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    }).catch((failure: unknown) => failure)

    expect(error).toBeInstanceOf(OcboxError)
    expect((error as OcboxError).code).toBe('PROVIDER_UNAVAILABLE')
    expect((error as OcboxError).message).toBe('No ocbox release is published yet.')
    expect((error as OcboxError).message).not.toBe('Could not find the latest release.')
  })

  it('tells the user to install from npm when no release is published', async () => {
    const previousBase = process.env['OCBOX_RELEASE_BASE']
    const previousVersion = process.env['OCBOX_VERSION']
    const previousExitCode = process.exitCode
    delete process.env['OCBOX_RELEASE_BASE']
    delete process.env['OCBOX_VERSION']
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ message: 'Not Found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
    )
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    try {
      await Update.run(['--check'], { root: process.cwd() })
      const stderr = stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
      const lines = stderr.replace(/\n$/, '').split('\n')
      expect(lines).toHaveLength(1)
      expect(lines[0]).not.toBe('')
      expect(lines[0]).toBe(
        'No ocbox release is published yet; install from npm instead: npm i -g opencloudbox',
      )
      expect(stderr).not.toContain('Could not find the latest release.')
      expect(process.exitCode).toBe(1)
    } finally {
      fetchSpy.mockRestore()
      stderrSpy.mockRestore()
      stdoutSpy.mockRestore()
      if (previousBase === undefined) delete process.env['OCBOX_RELEASE_BASE']
      else process.env['OCBOX_RELEASE_BASE'] = previousBase
      if (previousVersion === undefined) delete process.env['OCBOX_VERSION']
      else process.env['OCBOX_VERSION'] = previousVersion
      process.exitCode = previousExitCode
    }
  })
})

/**
 * Command-level runs. The command resolves the running package from the
 * checkout, whose version is `cliVersion()`; a local release directory pins
 * what it sees as the latest release, and both output streams are captured.
 * Every case here finishes before a real install would be needed.
 */
describe('ocbox update command', () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>
  let stdoutSpy: ReturnType<typeof vi.spyOn>
  const saved: Record<string, string | undefined> = {}

  function stderrText(): string {
    return stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
  }

  function stdoutText(): string {
    return stdoutSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
  }

  /**
   * The structured envelopes written to stdout, in order. `--json` writes
   * indented objects and `--jsonl` writes one object per line, so the whole
   * stream is split on top-level object boundaries rather than line breaks.
   */
  function parseEnvelopes(text: string): Record<string, unknown>[] {
    const envelopes: Record<string, unknown>[] = []
    let depth = 0
    let start = -1
    for (let index = 0; index < text.length; index += 1) {
      const character = text[index]
      if (character === '{') {
        if (depth === 0) start = index
        depth += 1
      } else if (character === '}' && depth > 0) {
        depth -= 1
        if (depth === 0 && start >= 0) {
          envelopes.push(JSON.parse(text.slice(start, index + 1)) as Record<string, unknown>)
          start = -1
        }
      }
    }
    return envelopes
  }

  beforeEach(() => {
    for (const name of [
      'OCBOX_RELEASE_BASE',
      'OCBOX_VERSION',
      'OCBOX_DISABLE_VERSION_GATE',
      'npm_config_prefix',
    ]) {
      saved[name] = process.env[name]
    }
    saved['exitCode'] = process.exitCode === undefined ? undefined : String(process.exitCode)
    process.exitCode = 0
    delete process.env['OCBOX_VERSION']
    // The startup gate must not add a line to these command outputs.
    process.env['OCBOX_DISABLE_VERSION_GATE'] = '1'
    stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  })

  afterEach(() => {
    stderrSpy.mockRestore()
    stdoutSpy.mockRestore()
    process.exitCode = saved['exitCode'] === undefined ? 0 : Number(saved['exitCode'])
    for (const name of [
      'OCBOX_RELEASE_BASE',
      'OCBOX_VERSION',
      'OCBOX_DISABLE_VERSION_GATE',
      'npm_config_prefix',
    ]) {
      const value = saved[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  it('says "--check" is up to date when the latest release is the running version', async () => {
    const { cliVersion } = await import('../../src/version/current.js')
    const same = join(root, `release-command-same-${++installCounter}`)
    await mkdir(same, { recursive: true })
    await makeTarball(cliVersion(), same)
    process.env['OCBOX_RELEASE_BASE'] = same

    await Update.run(['--check'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(stdoutText().trim()).toBe(`ocbox ${cliVersion()} is up to date`)
  })

  it('never downgrades: an older latest release installs nothing and says so', async () => {
    const older = join(root, `release-command-older-${++installCounter}`)
    await mkdir(older, { recursive: true })
    await makeTarball('0.0.1', older)
    process.env['OCBOX_RELEASE_BASE'] = older

    await Update.run([], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(stdoutText().trim()).toMatch(/^ocbox \d+\.\d+\.\d+ is already up to date$/)
    expect(stdoutText()).not.toContain('Updated ocbox')
  })

  it('prints the exact restore rename when the swap fails past the point of return', async () => {
    const { packageRoot, prefix } = await makeInstalled('0.1.0')
    fakeRunningPackage.root = packageRoot
    // The real global-prefix gate reads `npm prefix -g`, which honours
    // npm_config_prefix; point it at the fixture so the swap is attempted.
    saved['npm_config_prefix'] = process.env['npm_config_prefix']
    process.env['npm_config_prefix'] = prefix
    const newer = join(root, `release-command-double-${++installCounter}`)
    await mkdir(newer, { recursive: true })
    await makeTarball('99.0.1', newer)
    process.env['OCBOX_RELEASE_BASE'] = newer
    const backup = `${packageRoot}.ocbox-old-${process.pid}`
    // The install step runs the real swap with every rename failing after the
    // package has moved aside: the double failure the command must report.
    fakeRunningPackage.install = async (_tarball, layout) => {
      await replaceInstalledPackage(layout.packageRoot, join(newer, 'unused'), async (from, to) => {
        // Move-aside (to the backup) succeeds; swap-in and rollback (both back
        // to the target) fail.
        if (to === layout.packageRoot) throw new Error('EPERM: denied')
        await rename(from, to)
      })
    }
    try {
      await Update.run([], { root: process.cwd() })
    } finally {
      fakeRunningPackage.install = undefined
    }

    expect(process.exitCode).toBe(1)
    const stderr = stderrText()
    expect(stderr).toContain('no ocbox is installed at the package location now')
    expect(stderr).toContain(`opencloudbox.ocbox-old-${process.pid}`)
    expect(stderr).toContain(
      `Next: restore the previous copy with: ${restoreCommand(backup, packageRoot)}`,
    )
    // The backup is still on disk with the old install in it.
    expect(JSON.parse(await readFile(join(backup, 'package.json'), 'utf8')).version).toBe('0.1.0')
  })

  it('carries the same restore information in --json that the human output prints', async () => {
    const { packageRoot, prefix } = await makeInstalled('0.1.0')
    fakeRunningPackage.root = packageRoot
    saved['npm_config_prefix'] = process.env['npm_config_prefix']
    process.env['npm_config_prefix'] = prefix
    const newer = join(root, `release-command-json-${++installCounter}`)
    await mkdir(newer, { recursive: true })
    await makeTarball('99.0.2', newer)
    process.env['OCBOX_RELEASE_BASE'] = newer
    const backup = `${packageRoot}.ocbox-old-${process.pid}`
    fakeRunningPackage.install = async (_tarball, layout) => {
      await replaceInstalledPackage(layout.packageRoot, join(newer, 'unused'), async (from, to) => {
        if (to === layout.packageRoot) throw new Error('EPERM: denied')
        await rename(from, to)
      })
    }
    try {
      await Update.run(['--json'], { root: process.cwd() })
    } finally {
      fakeRunningPackage.install = undefined
    }

    // The error envelope on stderr carries the backup path and the exact
    // restore command, not only the human stderr line. It is the one document
    // this run writes: no second envelope on stdout.
    const errorEnvelope = JSON.parse(stderrText()) as Record<string, unknown>
    expect(errorEnvelope['kind']).toBe('error')
    const data = errorEnvelope['data'] as Record<string, unknown>
    const restores = data['restore'] as Record<string, unknown>[]
    expect(restores).toHaveLength(1)
    expect(restores[0]?.['backupPath']).toBe(backup)
    expect(restores[0]?.['targetPath']).toBe(packageRoot)
    expect(restores[0]?.['restoreCommand']).toBe(restoreCommand(backup, packageRoot))
    expect(restores[0]?.['reason']).toBe('failed')
    // `--json` is one JSON document on stdout in every case, and here the
    // run writes nothing there at all.
    expect(stdoutText()).toBe('')
    expect(stderrText()).not.toContain('Next: restore the previous copy with:')
    expect(JSON.parse(await readFile(join(backup, 'package.json'), 'utf8')).version).toBe('0.1.0')
  })

  it('reports a backup an interrupted run left in --json too, with the restore command', async () => {
    const { packageRoot } = await makeInstalled('0.1.0')
    // A killed swap: the backup holds the old install and the target is gone.
    const backup = `${packageRoot}.ocbox-old-${process.pid}`
    await rename(packageRoot, backup)
    fakeRunningPackage.root = packageRoot
    // A local release pins what `--check` sees, so the case never reaches
    // GitHub. Without it the release check is a real network call, and a
    // runner that cannot reach GitHub answers with an error envelope on
    // stderr and nothing on stdout, which fails here for a reason that has
    // nothing to do with the lone backup.
    const newer = join(root, `release-command-json-lone-${++installCounter}`)
    await mkdir(newer, { recursive: true })
    await makeTarball('99.0.6', newer)
    process.env['OCBOX_RELEASE_BASE'] = newer
    const savedHome = process.env['HOME']
    const savedLocalAppData = process.env['LOCALAPPDATA']
    process.env['HOME'] = join(root, `json-home-${++installCounter}`)
    delete process.env['LOCALAPPDATA']
    // The result envelope this case asserts on only exists if the release
    // check succeeds; a live GitHub call would turn a network hiccup or a rate
    // limit into a `PROVIDER_UNAVAILABLE` error on stderr and an empty stdout
    // (the `JSON.parse` below would then throw "Unexpected end of JSON
    // input"). Pin a local release directory the way the sibling cases do, so
    // this test proves the one-document guarantee without the network.
    const local = join(root, `release-command-interrupted-${++installCounter}`)
    await mkdir(local, { recursive: true })
    await makeTarball('99.0.1', local)
    process.env['OCBOX_RELEASE_BASE'] = local
    let output = ''
    try {
      // `--check` reaches the startup notice and the release check, which is
      // all this case needs; the lone backup is reported before either.
      await Update.run(['--check', '--json'], { root: process.cwd() })
    } finally {
      output = stdoutText()
      fakeRunningPackage.root = ''
      await rename(backup, packageRoot)
      delete process.env['OCBOX_RELEASE_BASE']
      if (savedHome === undefined) delete process.env['HOME']
      else process.env['HOME'] = savedHome
      if (savedLocalAppData === undefined) delete process.env['LOCALAPPDATA']
      else process.env['LOCALAPPDATA'] = savedLocalAppData
    }

    // One JSON document on stdout, and the restore facts are a field of its
    // result envelope — not a second envelope ahead of it.
    const parsed = JSON.parse(output) as Record<string, unknown>
    expect(parsed['kind']).toBe('result')
    const data = parsed['data'] as Record<string, unknown>
    const restores = data['restore'] as Record<string, unknown>[]
    expect(restores).toHaveLength(1)
    expect(restores[0]?.['backupPath']).toBe(backup)
    expect(restores[0]?.['targetPath']).toBe(packageRoot)
    expect(restores[0]?.['restoreCommand']).toBe(restoreCommand(backup, packageRoot))
    expect(restores[0]?.['reason']).toBe('interrupted')
    expect(parseEnvelopes(output)).toHaveLength(1)
    expect(stderrText()).not.toContain('An interrupted update left the previous copy')
  })

  /**
   * The interrupted-backup setup for the "one document" cases: a killed run
   * left its backup as the only copy under the install script's prefix, while
   * the running copy is a healthy npm-global install this run can replace.
   * That is exactly the state where the backup report and the result envelope
   * used to be two separate documents. The prefix and the package layout are
   * the ones each platform's install script and npm produce: `$HOME/.ocbox`
   * with `lib/node_modules/opencloudbox` on macOS and Linux,
   * `%LOCALAPPDATA%\ocbox` with `node_modules/opencloudbox` on Windows.
   */
  async function lonelyBackupBesideAnotherPrefix(): Promise<{
    packageRoot: string
    backup: string
    target: string
    restoreHome: () => void
  }> {
    const { packageRoot, prefix } = await makeInstalled('0.1.0')
    const home = join(root, `lone-other-home-${++installCounter}`)
    const localAppData = join(root, `lone-other-localappdata-${++installCounter}`)
    const target =
      process.platform === 'win32'
        ? join(localAppData, 'ocbox', 'node_modules', 'opencloudbox')
        : join(home, '.ocbox', 'lib', 'node_modules', 'opencloudbox')
    const backup = `${target}.ocbox-old-4242`
    await mkdir(backup, { recursive: true })
    await writeFile(join(backup, 'package.json'), JSON.stringify({ version: '0.1.0' }))
    fakeRunningPackage.root = packageRoot
    saved['npm_config_prefix'] = process.env['npm_config_prefix']
    process.env['npm_config_prefix'] = prefix
    saved['HOME'] = process.env['HOME']
    process.env['HOME'] = home
    const savedLocalAppData = process.env['LOCALAPPDATA']
    process.env['LOCALAPPDATA'] = localAppData
    return {
      packageRoot,
      backup,
      target,
      restoreHome: () => {
        if (saved['HOME'] === undefined) delete process.env['HOME']
        else process.env['HOME'] = saved['HOME']
        if (savedLocalAppData === undefined) delete process.env['LOCALAPPDATA']
        else process.env['LOCALAPPDATA'] = savedLocalAppData
      },
    }
  }

  it('keeps --json one document when a lone backup precedes a successful update', async () => {
    const { packageRoot, backup, target, restoreHome } = await lonelyBackupBesideAnotherPrefix()
    const newer = join(root, `release-command-lone-${++installCounter}`)
    await mkdir(newer, { recursive: true })
    await makeTarball('99.0.3', newer)
    process.env['OCBOX_RELEASE_BASE'] = newer
    let output = ''
    try {
      await Update.run(['--json'], { root: process.cwd() })
    } finally {
      output = stdoutText()
      fakeRunningPackage.root = ''
      restoreHome()
    }

    expect(process.exitCode ?? 0).toBe(0)
    // `JSON.parse` throws on two concatenated documents, so this is the
    // one-document guarantee itself, not a count of envelopes.
    const parsed = JSON.parse(output) as Record<string, unknown>
    expect(parsed['kind']).toBe('result')
    expect(parsed['name']).toBe('update.installed')
    const data = parsed['data'] as Record<string, unknown>
    expect(data['updated']).toBe(true)
    const restores = data['restore'] as Record<string, unknown>[]
    expect(restores).toHaveLength(1)
    expect(restores[0]?.['backupPath']).toBe(backup)
    expect(restores[0]?.['targetPath']).toBe(target)
    expect(restores[0]?.['reason']).toBe('interrupted')
    expect(restores[0]?.['restoreCommand']).toBe(restoreCommand(backup, target))
    // The healthy running install is gone; the other prefix was never touched.
    expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
      '99.0.3',
    )
  })

  it('keeps the update.backup event line on its own line under --jsonl', async () => {
    const { packageRoot, backup, target, restoreHome } = await lonelyBackupBesideAnotherPrefix()
    const newer = join(root, `release-command-jsonl-${++installCounter}`)
    await mkdir(newer, { recursive: true })
    await makeTarball('99.0.4', newer)
    process.env['OCBOX_RELEASE_BASE'] = newer
    let output = ''
    try {
      await Update.run(['--jsonl'], { root: process.cwd() })
    } finally {
      output = stdoutText()
      fakeRunningPackage.root = ''
      restoreHome()
    }

    const rawLines = output.split('\n').filter(Boolean)
    const lines = rawLines.map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(lines.map((envelope) => envelope['name'])).toEqual(['update.backup', 'update.installed'])
    // The event is the writer's sorted-key envelope, not a hand-built
    // `JSON.stringify`: its keys come out alphabetically like every other
    // envelope's, so `data` precedes `kind` precedes `name` and so on.
    expect(Object.keys(lines[0] ?? {})).toEqual([
      'data',
      'kind',
      'name',
      'schemaVersion',
      'timestamp',
    ])
    expect(Object.keys((lines[0]?.['data'] ?? {}) as Record<string, unknown>)).toEqual([
      'backupPath',
      'reason',
      'restoreCommand',
      'targetPath',
    ])
    // The result envelope on the next line has the same sorted key order.
    expect(Object.keys(lines[1] ?? {})).toEqual([
      'data',
      'kind',
      'name',
      'schemaVersion',
      'timestamp',
    ])
    // The event line keeps its own one-line envelope with the real paths, and
    // the result envelope carries the currentVersion data only.
    const event = lines[0]?.['data'] as Record<string, unknown>
    expect(event['backupPath']).toBe(backup)
    expect(event['targetPath']).toBe(target)
    expect(event['reason']).toBe('interrupted')
    expect(lines[0]?.['kind']).toBe('event')
    const result = lines[1]?.['data'] as Record<string, unknown> | undefined
    expect(result?.['updated']).toBe(true)
    expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
      '99.0.4',
    )
  })

  it('delivers a deferred signal after the run, and the result line survives a pipe', async () => {
    // The command must hand back a SIGINT it deferred mid-swap: if
    // `deliverDeferredSignal()` is removed from `run`, the queued signal is
    // simply dropped and the process would exit 0 with no signal at all, so
    // this asserts the death by SIGINT. stdout is a real pipe with a reader
    // that pauses, so the result line is still queued in this process when
    // the signal is delivered: without the flush the pipe would lose it.
    const { packageRoot, prefix } = await makeInstalled('0.1.0')
    fakeRunningPackage.root = packageRoot
    saved['npm_config_prefix'] = process.env['npm_config_prefix']
    process.env['npm_config_prefix'] = prefix
    const newer = join(root, `release-command-deferred-${++installCounter}`)
    await mkdir(newer, { recursive: true })
    await makeTarball('99.0.6', newer)
    process.env['OCBOX_RELEASE_BASE'] = newer
    // The real install step, with one seam: SIGINT this process at the
    // swap-in rename, exactly where a Ctrl-C during an update lands. The
    // replacement is a real staged package, so the swap completes.
    const staged = join(root, `deferred-staged-${++installCounter}`)
    await mkdir(join(staged, 'dist'), { recursive: true })
    await writeFile(
      join(staged, 'package.json'),
      JSON.stringify({ name: 'opencloudbox', version: '99.0.6' }),
    )
    fakeRunningPackage.install = async (_tarball, layout) => {
      await replaceInstalledPackage(layout.packageRoot, staged, async (from, to) => {
        if (to === layout.packageRoot) process.emit('SIGINT', 'SIGINT')
        await rename(from, to)
      })
    }
    const events: string[] = []
    // The command's delivery is `process.kill(process.pid, signal)`: record it
    // instead of killing the test runner, and note where it fell in the
    // sequence of writes.
    const savedKill = process.kill
    process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid === process.pid && typeof signal === 'string' && signal !== 'SIGKILL') {
        events.push(`deliver:${signal}`)
        return true
      }
      return savedKill(pid, signal)
    }) as typeof process.kill
    // The result line goes to a paused pipe, whose one-byte high-water mark
    // says every real write was backpressured. The zero-length write the
    // flush adds is the only one whose callback is queued behind a reader
    // that has not run yet: the pipe is never read, so that callback is the
    // flush finishing, and the signal must be delivered only after it.
    const pipe = new PassThrough({ highWaterMark: 1 })
    const written: string[] = []
    const received: string[] = []
    const savedWrite = process.stdout.write
    process.stdout.write = ((chunk: string, callback?: unknown) => {
      written.push(String(chunk))
      const accepted = pipe.write(chunk)
      if (typeof callback === 'function') {
        // The flush write: only now does a reader start, so everything
        // queued above drains in order, and the callback — the flush
        // finishing — fires once the queue is empty.
        pipe.on('data', (queued: Buffer) => received.push(String(queued)))
        const settle = (): void => {
          if (pipe.readableLength > 0) {
            setImmediate(settle)
            return
          }
          events.push('flushed')
          ;(callback as (error?: Error | null) => void)(null)
        }
        setImmediate(settle)
      }
      return accepted
    }) as typeof process.stdout.write
    // The flush reads `writableLength` off the stream it is given, so the
    // shim has to report the pipe's queue, not the real stdout's.
    Object.defineProperty(process.stdout, 'writableLength', {
      configurable: true,
      get: () => pipe.writableLength,
    })
    let output = ''
    try {
      await Update.run(['--json'], { root: process.cwd() })
      // Everything the run wrote came through the paused pipe, in order.
      output = received.join('')
    } finally {
      process.stdout.write = savedWrite
      delete (process.stdout as { writableLength?: number }).writableLength
      process.kill = savedKill
      fakeRunningPackage.install = undefined
      fakeRunningPackage.root = ''
    }

    // The flush finished before the signal was handed back, and the deferred
    // SIGINT was delivered exactly once: without `deliverDeferredSignal()` in
    // `run` it is dropped, and without the flush it fires first.
    expect(events).toEqual(['flushed', 'deliver:SIGINT'])
    // The result line survived the pipe whole, and the swap happened.
    const envelope = JSON.parse(output) as Record<string, unknown>
    expect(envelope['name']).toBe('update.installed')
    expect((envelope['data'] as Record<string, unknown>)['updated']).toBe(true)
    expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
      '99.0.6',
    )
    expect(written.join('')).toContain('"updated": true')
  })

  it('reports a lone backup beside an npm-global prefix on a real update', async () => {
    // The running copy is gone (an interrupted swap), so the only way to find
    // its backup is the `npm prefix -g` list, not `currentPackageRoot()`. A
    // real update (not `--check`) needs that list for the swap too, so it is
    // the mode that scans it.
    const prefix = join(root, `npm-global-${++installCounter}`)
    const target = join(prefix, 'lib', 'node_modules', 'opencloudbox')
    const backup = `${target}.ocbox-old-4242`
    await mkdir(backup, { recursive: true })
    await writeFile(join(backup, 'package.json'), JSON.stringify({ version: '0.1.0' }))
    fakeRunningPackage.root = ''
    saved['npm_config_prefix'] = process.env['npm_config_prefix']
    process.env['npm_config_prefix'] = prefix
    const savedHome = process.env['HOME']
    process.env['HOME'] = join(root, `lone-home-${++installCounter}`)
    delete process.env['LOCALAPPDATA']
    const older = join(root, `release-command-lone-npm-${++installCounter}`)
    await mkdir(older, { recursive: true })
    // An older release: the run reports the backup and then finds nothing to
    // install, so no swap touches the fixture.
    await makeTarball('0.0.1', older)
    process.env['OCBOX_RELEASE_BASE'] = older
    let stderr = ''
    try {
      await Update.run([], { root: process.cwd() })
    } finally {
      stderr = stderrText()
      if (savedHome === undefined) delete process.env['HOME']
      else process.env['HOME'] = savedHome
    }

    expect(stderr).toContain(`An interrupted update left the previous copy at ${backup}`)
    expect(stderr).toContain(`Restore it with: ${restoreCommand(backup, target)}`)
  })

  it('does not spawn npm on --check, so a lone backup beside the npm prefix waits for the update', async () => {
    // `--check` reports a release; it never swaps a package, so it must not
    // pay for the `npm prefix -g` process the wider scan needs. The install
    // script's prefix is still scanned, and a backup beside an npm-global
    // prefix is reported by the run that can actually replace it.
    const { packageRoot } = await makeInstalled('0.1.0')
    fakeRunningPackage.root = packageRoot
    const prefix = join(root, `npm-global-check-${++installCounter}`)
    const target = join(prefix, 'lib', 'node_modules', 'opencloudbox')
    const backup = `${target}.ocbox-old-4242`
    await mkdir(backup, { recursive: true })
    await writeFile(join(backup, 'package.json'), JSON.stringify({ version: '0.1.0' }))
    // The release fixture needs npm, so it is made before PATH is emptied.
    const real = join(root, `release-command-check-${++installCounter}`)
    await mkdir(real, { recursive: true })
    await makeTarball('99.0.5', real)
    saved['npm_config_prefix'] = process.env['npm_config_prefix']
    process.env['npm_config_prefix'] = prefix
    // A PATH with no npm on it: `--check` has nothing to spawn, so the run
    // still answers, and the scan never reaches the npm-prefix backup.
    const emptyBin = join(root, `empty-bin-${++installCounter}`)
    await mkdir(emptyBin, { recursive: true })
    const savedPath = process.env['PATH']
    const savedHome = process.env['HOME']
    let stderr = ''
    let output = ''
    try {
      process.env['PATH'] = emptyBin
      process.env['HOME'] = join(root, `check-home-${++installCounter}`)
      delete process.env['LOCALAPPDATA']
      process.env['OCBOX_RELEASE_BASE'] = real
      await Update.run(['--check', '--json'], { root: process.cwd() })
    } finally {
      stderr = stderrText()
      output = stdoutText()
      fakeRunningPackage.root = ''
      if (savedHome === undefined) delete process.env['HOME']
      else process.env['HOME'] = savedHome
      if (savedPath === undefined) delete process.env['PATH']
      else process.env['PATH'] = savedPath
    }

    expect(process.exitCode ?? 0).toBe(0)
    // The release check answered on its own, and the npm-prefix backup was
    // not reported: the scan never looked there.
    const result = JSON.parse(output) as Record<string, unknown>
    expect(result['name']).toBe('update.checked')
    const data = result['data'] as Record<string, unknown>
    expect(data['restore']).toBeUndefined()
    expect(stderr).not.toContain(`An interrupted update left the previous copy at ${backup}`)
  })

  it('exits non-zero on a checksum mismatch and names the refusal', async () => {
    const { packageRoot, prefix } = await makeInstalled('0.1.0')
    fakeRunningPackage.root = packageRoot
    saved['npm_config_prefix'] = process.env['npm_config_prefix']
    process.env['npm_config_prefix'] = prefix
    const tampered = join(root, `release-command-tampered-${++installCounter}`)
    await mkdir(tampered, { recursive: true })
    // A real newer tarball, so the command reaches the checksum step.
    await makeTarball('99.0.0', tampered)
    await writeFile(join(tampered, 'SHA256SUMS'), `${'0'.repeat(64)}  ocbox-99.0.0.tgz\n`)
    process.env['OCBOX_RELEASE_BASE'] = tampered

    await Update.run([], { root: process.cwd() })

    expect(process.exitCode).toBe(1)
    expect(stderrText()).toContain('Checksum mismatch for the release tarball')
    // The installed copy is untouched.
    expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
      '0.1.0',
    )
  })
})

/**
 * The startup gate starts beside the command and its answer describes the
 * copy that was running when the process started. `ocbox update` is the one
 * command that replaces that copy, so the notice printed after it must name
 * the new version, and an answer the new version already clears must print
 * nothing.
 */
describe('the startup gate notice after a finished update', () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>
  let stdoutSpy: ReturnType<typeof vi.spyOn>
  const savedEnvironment: Record<string, string | undefined> = {}

  function stderrText(): string {
    return stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
  }

  beforeEach(async () => {
    resetVersionGate()
    process.exitCode = 0
    for (const name of [
      'OCBOX_DISABLE_VERSION_GATE',
      'OCBOX_API_URL',
      'XDG_CACHE_HOME',
      'npm_config_prefix',
    ]) {
      savedEnvironment[name] = process.env[name]
    }
    delete process.env['OCBOX_DISABLE_VERSION_GATE']
    // The gate cache and the gate request both stay inside this test.
    process.env['XDG_CACHE_HOME'] = join(root, `gate-cache-${++installCounter}`)
    process.env['OCBOX_API_URL'] = 'https://api.example.test'
    stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  })

  afterEach(() => {
    stderrSpy.mockRestore()
    stdoutSpy.mockRestore()
    vi.unstubAllGlobals()
    resetVersionGate()
    process.exitCode = 0
    for (const [name, value] of Object.entries(savedEnvironment)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  it('prints the newly installed version in the notice, not the pre-update one', async () => {
    // The startup check runs against the running copy (the checkout, 0.1.0)
    // and answers "outdated" for a minimum above both versions. The command
    // then installs 99.0.2 over it. The notice printed afterwards must name
    // 99.0.2 — the copy on disk — and never the 0.1.0 that started the process.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ minCliVersion: '99.1.0' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    )
    const { packageRoot, prefix } = await makeInstalled('0.1.0')
    fakeRunningPackage.root = packageRoot
    process.env['npm_config_prefix'] = prefix
    const savedBase = process.env['OCBOX_RELEASE_BASE']
    const newer = join(root, `release-gate-notice-${++installCounter}`)
    await mkdir(newer, { recursive: true })
    await makeTarball('99.0.2', newer)
    process.env['OCBOX_RELEASE_BASE'] = newer
    let gate: ReturnType<typeof startStartupVersionGate>
    try {
      gate = startStartupVersionGate(['update'])
      await Update.run([], { root: process.cwd() })
    } finally {
      fakeRunningPackage.root = ''
      if (savedBase === undefined) delete process.env['OCBOX_RELEASE_BASE']
      else process.env['OCBOX_RELEASE_BASE'] = savedBase
    }

    expect(process.exitCode ?? 0).toBe(0)
    await printOutdatedNotice(gate?.check ?? Promise.resolve({ status: 'unknown' }))

    expect(stderrText()).toContain(
      'ocbox 99.0.2 is older than the minimum supported version 99.1.0; run: ocbox update',
    )
    expect(stderrText()).not.toContain('ocbox 0.1.0 is older')
  })

  it('prints nothing when the installed version clears the minimum the answer named', async () => {
    // The check answered "outdated 0.1.1" before the command replaced it; the
    // recorded version is above the minimum, so the notice is simply gone.
    await printOutdatedNotice(Promise.resolve({ status: 'outdated', minimumVersion: '0.4.0' }))
    expect(stderrText()).toContain('ocbox 0.1.1 is older than the minimum supported version 0.4.0')

    stderrSpy.mockClear()
    noteInstalledVersion('0.5.0')
    await printOutdatedNotice(Promise.resolve({ status: 'outdated', minimumVersion: '0.4.0' }))
    expect(stderrText()).toBe('')
  })
})
