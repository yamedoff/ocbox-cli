import { createHash } from 'node:crypto'
import { copyFile, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { newRequestId } from '../auth/errors.js'
import { OcboxError } from '../errors/index.js'
import { normalizeVersion } from '../version/version.js'
import { CHECKSUM_FILE_NAME, LATEST_RELEASE_API_URL, RELEASE_BASE_URL } from './source.js'

export type ReleaseSourceKind = 'directory' | 'mirror' | 'github'

export interface ReleaseSource {
  readonly base: string
  readonly kind: ReleaseSourceKind
}

export interface ReleaseFetchOptions {
  readonly fetch?: typeof globalThis.fetch | undefined
  readonly timeoutMilliseconds?: number | undefined
}

const ASSET_TIMEOUT_MILLISECONDS = 5 * 60_000

export const RELEASE_NOT_PUBLISHED_MESSAGE = 'No ocbox release is published yet.'

export class ReleaseNotPublishedError extends OcboxError {
  constructor() {
    super({
      code: 'PROVIDER_UNAVAILABLE',
      message: RELEASE_NOT_PUBLISHED_MESSAGE,
      requestId: newRequestId(),
    })
    this.name = 'ReleaseNotPublishedError'
  }
}

function releaseError(
  code: 'CONFIG_INVALID' | 'PROVIDER_UNAVAILABLE',
  message: string,
): OcboxError {
  return new OcboxError({ code, message, requestId: newRequestId() })
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Mirrors install.sh: a configured local directory wins, then a non-default
 * mirror, then the canonical GitHub release API.
 *
 * A GitHub release download URL configured as `OCBOX_RELEASE_BASE` is treated
 * as the GitHub source too: one who installed from a tag URL
 * (`.../releases/download/v0.1.0`) or the `latest/download` alias can update
 * from it, and it is held to the same asset-host allowlist as the canonical
 * base. Any other configured HTTP base is a mirror with the same-origin rule.
 * A tag URL cannot list assets, so the version comes from the tag itself.
 */
export async function resolveReleaseSource(
  environment: NodeJS.ProcessEnv = process.env,
): Promise<ReleaseSource> {
  // Environment is an index signature; bracket access is required by TypeScript.
  // biome-ignore lint/complexity/useLiteralKeys: see explanation above
  const configured = environment['OCBOX_RELEASE_BASE']?.trim()
  const base = (
    configured === undefined || configured === '' ? RELEASE_BASE_URL : configured
  ).replace(/\/+$/, '')
  if (await isDirectory(base)) return { base, kind: 'directory' }
  if (base === RELEASE_BASE_URL || githubReleaseBase(base) !== undefined) {
    return { base, kind: 'github' }
  }
  return { base, kind: 'mirror' }
}

/** The tag in a GitHub release download URL, when `base` is one. */
const GITHUB_RELEASE_DOWNLOAD =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/releases\/(?:latest\/download|download\/([^/?#\s]+))$/

interface GithubReleaseBase {
  readonly owner: string
  readonly repository: string
  /** `undefined` for the `latest/download` alias, which GitHub keeps current. */
  readonly tag: string | undefined
}

export function githubReleaseBase(base: string): GithubReleaseBase | undefined {
  const match = GITHUB_RELEASE_DOWNLOAD.exec(base)
  if (match === null) return undefined
  const [, owner, repository, tag] = match
  if (owner === undefined || repository === undefined) return undefined
  return { owner, repository, tag }
}

/** `OCBOX_VERSION` pins a release exactly as the install scripts allow. */
export function requestedReleaseVersion(
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  // Environment is an index signature; bracket access is required by TypeScript.
  // biome-ignore lint/complexity/useLiteralKeys: see explanation above
  const configured = environment['OCBOX_VERSION']?.trim()
  if (configured === undefined || configured === '') return undefined
  return normalizeVersion(configured)
}

async function responseText(response: Response): Promise<string> {
  if (!response.ok) {
    throw releaseError('PROVIDER_UNAVAILABLE', 'Could not read the latest release version.')
  }
  return (await response.text()).trim()
}

export async function latestReleaseVersion(
  source: ReleaseSource,
  options: ReleaseFetchOptions & { readonly requestedVersion?: string | undefined } = {},
): Promise<string> {
  if (options.requestedVersion !== undefined && options.requestedVersion !== '') {
    return options.requestedVersion
  }
  if (source.kind === 'directory') {
    const tarballs = (await readdir(source.base)).filter(
      (name) => name.startsWith('ocbox-') && name.endsWith('.tgz'),
    )
    if (tarballs.length === 0) {
      throw releaseError(
        'CONFIG_INVALID',
        'No release tarball was found in the release directory. Set OCBOX_VERSION.',
      )
    }
    if (tarballs.length > 1) {
      throw releaseError(
        'CONFIG_INVALID',
        'More than one release tarball was found in the release directory. Set OCBOX_VERSION.',
      )
    }
    const name = tarballs[0] as string
    // Keep the exact filename-derived version: install.sh accepts a local
    // `ocbox-v0.2.0.tgz`, so the tarball name must stay byte-for-byte the same.
    const version = name.slice('ocbox-'.length, -'.tgz'.length).trim()
    if (version === '') {
      throw releaseError('CONFIG_INVALID', 'Could not determine the release version.')
    }
    return version
  }
  const fetchImpl = options.fetch ?? globalThis.fetch
  if (source.kind === 'mirror') {
    const response = await fetchImpl(`${source.base}/LATEST`, {
      headers: { accept: 'text/plain' },
      signal: AbortSignal.timeout(options.timeoutMilliseconds ?? ASSET_TIMEOUT_MILLISECONDS),
    })
    const tag = await responseText(response)
    const version = normalizeVersion(tag)
    if (version === '') {
      throw releaseError('CONFIG_INVALID', 'Could not read the latest release version.')
    }
    return version
  }
  // A tag URL names its release; only the canonical base and the
  // `latest/download` alias need GitHub to say which release is current.
  const pinnedTag = githubReleaseBase(source.base)?.tag
  if (pinnedTag !== undefined) {
    const version = normalizeVersion(pinnedTag)
    if (version === '') {
      throw releaseError('CONFIG_INVALID', 'Could not read the latest release version.')
    }
    return version
  }
  const apiUrl = apiForReleaseBase(source.base)
  const response = await fetchImpl(apiUrl, {
    headers: { accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(options.timeoutMilliseconds ?? ASSET_TIMEOUT_MILLISECONDS),
  })
  if (response.status === 404) {
    throw new ReleaseNotPublishedError()
  }
  if (!response.ok) {
    throw releaseError('PROVIDER_UNAVAILABLE', 'Could not find the latest release.')
  }
  const body: unknown = await response.json()
  const tag =
    body !== null && typeof body === 'object' && 'tag_name' in body
      ? (body as { tag_name?: unknown }).tag_name
      : undefined
  if (typeof tag !== 'string' || tag.trim() === '') {
    throw releaseError('CONFIG_INVALID', 'Could not read the latest release version.')
  }
  return normalizeVersion(tag)
}

/** The latest-release API for a `github` source's repository. */
function apiForReleaseBase(base: string): string {
  const parsed = githubReleaseBase(base)
  if (parsed === undefined || base === RELEASE_BASE_URL) return LATEST_RELEASE_API_URL
  return `https://api.github.com/repos/${parsed.owner}/${parsed.repository}/releases/latest`
}

function safeAssetName(name: string): boolean {
  return name !== '' && !name.includes('/') && !name.includes('\\') && name !== '.' && name !== '..'
}

/**
 * The release download host (`github.com/<owner>/<repo>/releases/latest/download`)
 * answers with a chain of redirects; the browser and `curl -L` in the install
 * scripts follow it. Today's chain for a public release asset is `github.com`
 * -> `release-assets.githubusercontent.com` (a timed, signed URL into blob
 * storage; checked with `curl -sI` against public releases), and older/other
 * accounts have used `objects.githubusercontent.com`. Exactly these hosts are
 * allowed when the configured base is the canonical GitHub release base; every
 * other redirect target, and any redirect away from a mirror, is refused
 * rather than followed.
 */
const GITHUB_RELEASE_ASSET_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
])

function isAllowedRedirect(start: URL, final: URL, source: ReleaseSource): boolean {
  if (final.origin === start.origin) return true
  return source.kind === 'github' && GITHUB_RELEASE_ASSET_HOSTS.has(final.hostname)
}

export async function fetchReleaseAsset(
  source: ReleaseSource,
  name: string,
  destination: string,
  options: ReleaseFetchOptions = {},
): Promise<void> {
  if (!safeAssetName(name)) {
    throw releaseError('CONFIG_INVALID', 'The release asset name is not valid.')
  }
  if (source.kind === 'directory') {
    try {
      await copyFile(join(source.base, name), destination)
    } catch {
      throw releaseError(
        'CONFIG_INVALID',
        `Release asset ${name} was not found in the release directory.`,
      )
    }
    return
  }
  const fetchImpl = options.fetch ?? globalThis.fetch
  const start = new URL(`${source.base}/${name}`)
  const response = await fetchImpl(start, {
    headers: { accept: 'application/octet-stream' },
    signal: AbortSignal.timeout(options.timeoutMilliseconds ?? ASSET_TIMEOUT_MILLISECONDS),
  })
  if (!response.ok) {
    throw releaseError('PROVIDER_UNAVAILABLE', `Could not download ${name}.`)
  }
  // `fetch` follows redirects by default, and a followed redirect is exactly
  // the case where the bytes no longer come from the configured release
  // source. The final URL is checked against the origin rule before the body
  // is read, so a cross-host redirect is refused with nothing written.
  let finalUrl: URL
  try {
    finalUrl = new URL(response.url === '' ? start.href : response.url)
  } catch {
    throw releaseError(
      'PROVIDER_UNAVAILABLE',
      `Refusing to download ${name}: the release source's final URL could not be read.`,
    )
  }
  if (!isAllowedRedirect(start, finalUrl, source)) {
    // The host only: an error message may not carry a URL (the schema's drive
    // path rule reads the `s:/` in `https://` as a local path).
    throw releaseError(
      'PROVIDER_UNAVAILABLE',
      `Refusing to download ${name}: the release source redirected to the host ` +
        `${finalUrl.hostname}, which is neither the configured release host nor a known ` +
        'GitHub release-asset host.',
    )
  }
  await writeFile(destination, Buffer.from(await response.arrayBuffer()))
}

/** Reads the expected lowercase SHA-256 for `asset` from a SHA256SUMS file. */
export async function readExpectedChecksum(checksumPath: string, asset: string): Promise<string> {
  const text = await readFile(checksumPath, 'utf8')
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    const digest = parts[0]
    const listed = parts[1]
    if (digest === undefined || listed === undefined) continue
    if (listed.replace(/^\*/, '') !== asset) continue
    const normalized = digest.toLowerCase()
    if (!/^[a-f0-9]{64}$/.test(normalized)) break
    return normalized
  }
  throw releaseError('CONFIG_INVALID', `${CHECKSUM_FILE_NAME} does not list ${asset}.`)
}

export async function verifyReleaseChecksum(file: string, expected: string): Promise<void> {
  const actual = createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
  if (actual !== expected.toLowerCase()) {
    throw releaseError(
      'CONFIG_INVALID',
      'Checksum mismatch for the release tarball. Refusing to install.',
    )
  }
}
