import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { newRequestId } from '../../src/auth/errors.js'
import Update, { updateFailure } from '../../src/commands/update.js'
import { OcboxError } from '../../src/errors/index.js'
import {
  installedLayout,
  installReleaseTarball,
  NotInstalledError,
  ReplaceFailedError,
  replaceInstalledPackage,
  restoreCommand,
  sweepStaleBackups,
} from '../../src/release/install.js'
import { runUpdate } from '../../src/release/update.js'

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
    installReleaseTarball: (
      tarball: string,
      layout: { packageRoot: string; prefix: string },
      expectedVersion: string,
      environment: NodeJS.ProcessEnv,
    ) =>
      fakeRunningPackage.install === undefined
        ? actual.installReleaseTarball(tarball, layout, expectedVersion, environment)
        : fakeRunningPackage.install(tarball, layout, expectedVersion, environment),
  }
})

const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const roots: string[] = []
let root: string
let release: string
let tarballName: string
let installCounter = 0

function unixEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env }
  // A developer or CI pin must never decide which release these tests install.
  delete environment['OCBOX_VERSION']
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

    expect(() => installedLayout(resolved)).toThrow(/can only replace an installed ocbox/)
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

  it('rejects a package directory that is not a global npm install', () => {
    expect(() => installedLayout(join(root, 'checkout', 'opencloudbox'))).toThrow(
      /can only replace an installed ocbox/,
    )
  })

  it('names the way out when the running copy cannot be replaced', async () => {
    expect(() => installedLayout(join(root, 'checkout', 'opencloudbox'))).toThrow(NotInstalledError)
    const mapped = updateFailure(new NotInstalledError())
    expect(mapped).toBeInstanceOf(OcboxError)
    expect((mapped as OcboxError).code).toBe('CONFIG_INVALID')
    expect((mapped as OcboxError).message).toContain('reinstall it with the install script')
    // The README's Install section has no curl-pipe one-liner for an
    // unpublished release, so the next step points at that section rather
    // than promising a one-line command it does not contain. The next step is
    // checked against the README itself, not just a list of forbidden words.
    const readme = await readFile(new URL('../../README.md', import.meta.url), 'utf8')
    const installHeading = readme.indexOf('## Install')
    const updateHeading = readme.indexOf('## Update')
    expect(installHeading).toBeGreaterThanOrEqual(0)
    expect(updateHeading).toBeGreaterThan(installHeading)
    const installSection = readme.slice(installHeading, updateHeading)
    expect(installSection).toContain('install.sh')
    expect(installSection).not.toMatch(/\b(?:curl|wget)\b[^\n]*\|\s*(?:ba)?sh\b/i)
    const nextStep = (mapped as OcboxError).details?.['nextStep']
    expect(nextStep).toContain('README')
    expect(nextStep).toContain('Install section')
    expect(nextStep).toContain('ocbox update')
    expect(nextStep).not.toMatch(/one-line|shell script|curl|wget|\|\s*sh\b/i)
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

  beforeEach(() => {
    for (const name of ['OCBOX_RELEASE_BASE', 'OCBOX_VERSION', 'OCBOX_DISABLE_VERSION_GATE']) {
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
    for (const name of ['OCBOX_RELEASE_BASE', 'OCBOX_VERSION', 'OCBOX_DISABLE_VERSION_GATE']) {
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
    const { packageRoot } = await makeInstalled('0.1.0')
    fakeRunningPackage.root = packageRoot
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

  it('exits non-zero on a checksum mismatch and names the refusal', async () => {
    const { packageRoot } = await makeInstalled('0.1.0')
    fakeRunningPackage.root = packageRoot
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
