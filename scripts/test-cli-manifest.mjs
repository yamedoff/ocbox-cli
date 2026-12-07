import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const directory = await mkdtemp(join(tmpdir(), 'ocbox-manifest-'))
try {
  // Exercise the standalone package layout used by npm and the base image.
  // An unrelated command deliberately throws on import. A working build cache
  // must load auth:logout directly without executing that command at startup.
  await cp(join(root, 'dist'), join(directory, 'dist'), { recursive: true })
  await cp(join(root, 'package.json'), join(directory, 'package.json'))
  await cp(join(root, 'oclif.manifest.json'), join(directory, 'oclif.manifest.json'))
  const poison = 'UNSELECTED_COMMAND_IMPORTED'
  await writeFile(
    join(directory, 'dist', 'commands', 'agent', 'doctor.js'),
    `throw new Error('${poison}')\n`,
  )
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    [join(directory, 'dist', 'index.js'), 'auth', 'logout', '--help'],
    { cwd: directory, timeout: 30_000, windowsHide: true },
  )
  assert(stdout.includes('USAGE'), 'selected command must render its help')
  assert(!stderr.includes(poison), 'startup must not import unrelated commands')

  const entry = join(directory, 'dist', 'index.js')
  for (const [args, expected] of [
    [['help'], 'preview'],
    [['version'], 'opencloudbox/'],
    [['-v'], 'opencloudbox/'],
  ]) {
    const alias = await promisify(execFile)(process.execPath, [entry, ...args], {
      cwd: directory,
      timeout: 30_000,
      windowsHide: true,
    })
    assert(alias.stdout.includes(expected), `${args.join(' ')} alias must produce ${expected}`)
  }
  const help = await promisify(execFile)(process.execPath, [entry, '--help'], {
    cwd: directory,
    timeout: 30_000,
    windowsHide: true,
  })
  assert(help.stdout.includes('preview'), 'root help must expose the preview topic')
  assert(
    help.stdout.includes('unavailable on hosted boxes'),
    'root help must mark preview as unavailable on hosted boxes',
  )
  for (const step of ['auth login', 'init', 'start', 'sync push', 'exec -- npm test']) {
    assert(
      help.stdout.includes(`$ ocbox ${step}`),
      `root help must include getting started: ${step}`,
    )
  }

  if (process.platform === 'win32') {
    const launchScript = `
      import assert from 'node:assert/strict';
      import { pathToFileURL } from 'node:url';
      const expected = process.env.SHELL ?? 'cmd.exe';
      await import(pathToFileURL(process.argv[1]).href);
      assert.equal(process.env.SHELL, expected);
    `
    const withoutShell = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !['shell', 'comspec'].includes(name.toLowerCase()),
      ),
    )
    for (const shell of [undefined, 'explicit-shell']) {
      const result = await promisify(execFile)(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          launchScript,
          join(directory, 'dist', 'index.js'),
          '--version',
        ],
        {
          cwd: directory,
          timeout: 30_000,
          windowsHide: true,
          env: {
            ...withoutShell,
            COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
            ...(shell === undefined ? {} : { SHELL: shell }),
          },
        },
      )
      assert(result.stdout.includes('opencloudbox/'), 'Windows entry point must run')
    }
  }
  console.log('CLI manifest lazy command loading passed')
} finally {
  await rm(directory, { recursive: true, force: true })
}
