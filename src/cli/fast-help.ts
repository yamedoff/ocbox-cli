/**
 * Root help and version text rendered without `@oclif/core`.
 *
 * `ocbox --version` and a bare `ocbox --help` are the two most frequent
 * invocations, and loading the framework to print two static documents cost
 * more than the rest of the process. Everything here reads the shipped
 * `oclif.manifest.json`, the package manifest and the program the entry point
 * was launched as, using oclif's root help layout plus the product's concise
 * GETTING STARTED sequence at oclif's width: 80 columns unless the terminal
 * reports a larger one.
 *
 * The fallback is total: a manifest that is missing or malformed returns
 * `undefined`, and the caller runs the ordinary oclif entry point instead.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

interface ManifestFlag {
  readonly description?: string
  readonly hidden?: boolean
}

export interface ManifestCommand {
  readonly description?: string
  readonly hidden?: boolean
  readonly flags?: Readonly<Record<string, ManifestFlag>>
}

export interface OclifManifest {
  readonly commands: Readonly<Record<string, ManifestCommand>>
}

interface PackageManifest {
  readonly name?: string
  readonly version?: string
  readonly description?: string
  readonly oclif?: {
    readonly bin?: string
    readonly description?: string
    readonly topicSeparator?: string
  }
}

/** The width oclif's help formatter uses when stdout is not a terminal. */
const FALLBACK_WIDTH = 80
/** oclif clamps narrower terminals to 40 columns; below that it uses this. */
const MINIMUM_WIDTH = 40
/** oclif reads a fixed width override from this variable before the terminal. */
const COLUMNS_ENV = 'OCLIF_COLUMNS'

/**
 * The installed package root. `package.json` must be read through the
 * package's own `exports` self-reference (`opencloudbox/package.json`), which
 * resolves in the source tree, a pnpm link and an installed layout; a path
 * relative to this bundle's URL is not stable because shared chunks land
 * beside `dist/index.js`.
 */
function installedRoot(): string {
  return dirname(createRequire(import.meta.url).resolve('opencloudbox/package.json'))
}

/** The directory the running entry point was launched from. */
export function entryDirectory(entryUrl: string): string {
  return dirname(fileURLToPath(entryUrl))
}

function readJson<Value>(path: string): Value | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Value
  } catch {
    return undefined
  }
}

/**
 * The package manifest an entry point belongs to: `directory` still holds it
 * (a release tarball or a checkout), else the installed package's own copy.
 */
export function readPackageManifest(directory: string): PackageManifest | undefined {
  const local = readJson<PackageManifest>(join(directory, 'package.json'))
  if (local !== undefined && typeof local.version === 'string') return local
  const installed = readJson<PackageManifest>(join(installedRoot(), 'package.json'))
  return installed !== undefined && typeof installed.version === 'string' ? installed : undefined
}

/**
 * The shipped command cache. It is built beside the entry point
 * (`<root>/oclif.manifest.json`) and ships in the package root; both are tried.
 */
export function readOclifManifest(directory: string): OclifManifest | undefined {
  const manifest =
    readJson<OclifManifest>(join(directory, 'oclif.manifest.json')) ??
    readJson<OclifManifest>(join(installedRoot(), 'oclif.manifest.json'))
  if (manifest === undefined || typeof manifest.commands !== 'object' || manifest.commands === null)
    return undefined
  return manifest
}

/**
 * The `opencloudbox/0.1.0 linux-x64 node-v24.20.0` line oclif builds as
 * `name/version platform-arch node-<version>`; `ia32` is reported as `x86`
 * exactly as oclif does.
 */
export function versionLine(
  manifest: PackageManifest,
  platform: NodeJS.Platform = process.platform,
  architecture: string = process.arch,
): string {
  const name = manifest.name ?? 'opencloudbox'
  const version = manifest.version ?? '0.0.0'
  const arch = architecture === 'ia32' ? 'x86' : architecture
  return `${name}/${version} ${platform}-${arch} node-${process.version}`
}

/**
 * oclif colours help sections with `ansi-styles` and `supports-color`: colour
 * appears when a TTY (or `FORCE_COLOR`) allows it on both streams, and is
 * always off when either stream redirects to a file or pipe.
 */
function colourEnabled(
  environment: NodeJS.ProcessEnv,
  stdout: { isTTY?: boolean },
  stderr: { isTTY?: boolean },
): boolean {
  // Environment is an index signature; bracket access is required by TypeScript.
  // biome-ignore lint/complexity/useLiteralKeys: see explanation above
  if (environment['NO_COLOR'] !== undefined) return false
  // biome-ignore lint/complexity/useLiteralKeys: see explanation above
  if (environment['TERM'] === 'dumb') return false
  // biome-ignore lint/complexity/useLiteralKeys: see explanation above
  const forced = environment['FORCE_COLOR']
  if (forced === '0' || forced === 'false') return false
  if (forced !== undefined) return true
  return stdout.isTTY === true && stderr.isTTY === true
}

function terminalWidth(
  environment: NodeJS.ProcessEnv,
  stdout: { columns?: number; isTTY?: boolean },
): number {
  // biome-ignore lint/complexity/useLiteralKeys: Environment is an index signature.
  const override = Number.parseInt(environment[COLUMNS_ENV] ?? '', 10)
  if (Number.isFinite(override) && override > 0) return override
  if (stdout.isTTY !== true) return FALLBACK_WIDTH
  const width = stdout.columns ?? 0
  if (width < 1) return FALLBACK_WIDTH
  return width < MINIMUM_WIDTH ? MINIMUM_WIDTH : width
}

/**
 * Greedy word wrap matching `wrap-ansi`'s soft wrapping for plain text: break
 * at spaces once a line would exceed the width. A word longer than the width
 * is left whole rather than split, which is what the formatter does to its
 * summary column.
 */
export function wrapText(text: string, width: number): string {
  const words = text.split(/[\s\n]+/).filter((word) => word.length > 0)
  if (words.length === 0) return ''
  const lines: string[] = []
  let current = ''
  for (const word of words) {
    if (current.length === 0) {
      current = word
      continue
    }
    if (current.length + 1 + word.length <= width) {
      current = `${current} ${word}`
      continue
    }
    lines.push(current)
    current = word
  }
  lines.push(current)
  return lines.join('\n')
}

function indent(text: string, spaces: number): string {
  const pad = ' '.repeat(spaces)
  return text
    .split('\n')
    .map((line) => (line.length === 0 ? line : `${pad}${line}`))
    .join('\n')
}

const BOLD_ON = '\u001B[1m'
const BOLD_OFF = '\u001B[22m'

function header(text: string, colour: boolean): string {
  return colour ? `${BOLD_ON}${text}${BOLD_OFF}` : text
}

/**
 * oclif's two-column list: every left column is padded to the widest name
 * plus two spaces, and every right column wraps to the remaining width.
 *
 * This renders the list form only. oclif switches the whole list to its
 * stacked form when one row wraps past four lines; the committed manifest
 * never does that at any width down to 10 columns, and the fast path's
 * fallback covers a manifest that ever would.
 */
function renderRows(rows: readonly (readonly [string, string])[], width: number): string {
  const visible = rows.filter(([left, right]) => left.length > 0 || right.length > 0)
  if (visible.length === 0) return ''
  const column = Math.max(...visible.map(([left]) => left.length))
  return visible
    .map(([left, right]) => {
      const wrapped = wrapText(right.trim(), width - (column + 2)).split('\n')
      const first = wrapped[0] ?? ''
      const rest = wrapped.slice(1)
      if (first.length === 0 && rest.length === 0) return left.trim()
      const head = `${left.trim()}${' '.repeat(column - left.trim().length + 2)}${first}`
      return rest.length === 0 ? head : `${head}\n${indent(rest.join('\n'), column + 2)}`
    })
    .join('\n')
}

function section(title: string, body: string, colour: boolean): string {
  return `${header(title, colour)}\n${indent(body, 2)}`
}

/**
 * The one-line summary oclif prints beside a topic or command: the first line
 * of its description. A command's `summary` field wins in oclif but the
 * manifest records descriptions only.
 */
function summaryOf(command: ManifestCommand): string {
  return (command.description ?? '').split('\n')[0] ?? ''
}

/**
 * Renders `ocbox --help` from the committed manifest. The layout follows
 * oclif, while topic commands appear only in TOPICS rather than being repeated
 * in COMMANDS. Returns `undefined` when the manifest is unavailable so the
 * caller falls back to oclif itself.
 *
 * oclif's root help is its root formatter (summary, VERSION, USAGE), the top
 * level topics — every first segment of a nested command id, named by its
 * topic command's description — then the commands with no topic segment. One
 * blank line separates each part and one follows the last, exactly as its
 * `showRootHelp` logs them.
 */
export function renderRootHelp(options: {
  readonly packageManifest: PackageManifest
  readonly oclifManifest: OclifManifest
  readonly colour: boolean
  readonly width: number
  readonly platform?: NodeJS.Platform
  readonly architecture?: string
}): string {
  const { packageManifest, oclifManifest, colour, width } = options
  const separator = packageManifest.oclif?.topicSeparator === ':' ? ':' : ' '
  // oclif prints `pjson.oclif.bin` (always `ocbox`) for both binary aliases.
  const bin = packageManifest.oclif?.bin ?? packageManifest.name ?? 'ocbox'
  const summary = packageManifest.oclif?.description ?? packageManifest.description ?? ''
  const byId = new Map<string, ManifestCommand & { id: string }>(
    Object.entries(oclifManifest.commands).map(([id, command]) => [id, { ...command, id }]),
  )
  const visible = [...byId.values()].filter((command) => command.hidden !== true)
  // A topic exists when a non-hidden command sits beneath it; hidden children
  // alone (`preview:create`) do not create a topic line. Without a topic
  // command of its own, the topic takes its first child's description, which
  // is what oclif synthesizes.
  const allIds = [...byId.keys()]
  const childrenOf = (topic: string): string[] =>
    allIds.filter((id) => id.startsWith(`${topic}:`)).sort()
  const topics = [
    ...new Set(allIds.filter((id) => id.includes(':')).map((id) => id.split(':')[0] ?? '')),
  ]
    .sort()
    .filter((topic) => byId.get(topic)?.hidden !== true)
    .filter((topic) => childrenOf(topic).some((id) => byId.get(id)?.hidden !== true))
  const topicSummary = (topic: string): string => {
    const own = byId.get(topic)
    if (own !== undefined) return summaryOf(own)
    const first = childrenOf(topic)[0]
    const child = first === undefined ? undefined : byId.get(first)
    return child === undefined ? '' : summaryOf(child)
  }
  const commands = visible
    // A topic's own command is already discoverable in TOPICS; listing it a
    // second time in COMMANDS only adds duplicate noise on the root screen.
    .filter((command) => !command.id.includes(':') && !topics.includes(command.id))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  const parts = [
    summary,
    section(
      'VERSION',
      wrapText(versionLine(packageManifest, options.platform, options.architecture), width - 2),
      colour,
    ),
    section('USAGE', `$ ${bin} [COMMAND]`, colour),
    section(
      'GETTING STARTED',
      [
        `$ ${bin} auth login`,
        `$ ${bin} init  # or: ${bin} project create`,
        `$ ${bin} start`,
        `$ ${bin} sync push`,
        `$ ${bin} exec -- npm test`,
      ].join('\n'),
      colour,
    ),
    topics.length > 0
      ? section(
          'TOPICS',
          renderRows(
            topics.map((topic) => [topic, topicSummary(topic)]),
            width - 2,
          ),
          colour,
        )
      : '',
    commands.length > 0
      ? section(
          'COMMANDS',
          renderRows(
            commands.map((command) => [command.id.replaceAll(':', separator), summaryOf(command)]),
            width - 2,
          ),
          colour,
        )
      : '',
  ].filter((part) => part.length > 0)
  return `${parts.join('\n\n')}\n\n`
}

/** Reads what `renderRootHelp` needs from `directory` (the entry's directory). */
export function rootHelpFromDisk(
  directory: string,
  options: {
    readonly stdout?: { columns?: number; isTTY?: boolean }
    readonly stderr?: { isTTY?: boolean }
    readonly environment?: NodeJS.ProcessEnv
  } = {},
): string | undefined {
  const packageManifest = readPackageManifest(directory)
  const oclifManifest = readOclifManifest(directory)
  if (packageManifest === undefined || oclifManifest === undefined) return undefined
  const environment = options.environment ?? process.env
  return renderRootHelp({
    architecture: process.arch,
    colour: colourEnabled(
      environment,
      options.stdout ?? process.stdout,
      options.stderr ?? process.stderr,
    ),
    oclifManifest,
    packageManifest,
    platform: process.platform,
    width: terminalWidth(environment, options.stdout ?? process.stdout),
  })
}

/** The `ocbox --version` line, or `undefined` when the package manifest is absent. */
export function versionFromDisk(directory: string): string | undefined {
  const manifest = readPackageManifest(directory)
  return manifest === undefined ? undefined : versionLine(manifest)
}
