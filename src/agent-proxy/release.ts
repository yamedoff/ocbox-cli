import { execFile } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { ExclusiveFileLock } from '../state/exclusive-file-lock.js'
import { resolveAgentProxyPaths, type AgentProxyPaths } from './config.js'

const execFileAsync = promisify(execFile)
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024

/** The complete release upgrade unit: replace this one pinned record. */
export const AGENT_PROXY_RELEASE = {
  version: '8.1.23',
  assets: {
    'darwin/arm64': {
      suffix: 'darwin_aarch64.tar.gz',
      sha256: 'f519c572bfaa06244e9ce9c2146255e6b628bd5f034138d8c983b2eb4b610619',
    },
    'darwin/x64': {
      suffix: 'darwin_amd64.tar.gz',
      sha256: '9dfebec66113bc611c247cf805aef5d5c62194475e16c016c83cf25cc2a17d2f',
    },
    'linux/arm64': {
      suffix: 'linux_aarch64.tar.gz',
      sha256: '69595e2bd2d9f96bf97ab0c62f6c17030df1ed39f249d7930212845561a8a2d8',
    },
    'linux/x64': {
      suffix: 'linux_amd64.tar.gz',
      sha256: '29bf9f8e78220c627e3bb04e7a9cded00daa0286e7cbdd6fb590abbd1d01ebb2',
    },
    'win32/arm64': {
      suffix: 'windows_aarch64.zip',
      sha256: 'aad2ed2b1077837474e559e04814dba407f5eaa1f80773fc1819ec1413eef839',
    },
    'win32/x64': {
      suffix: 'windows_amd64.zip',
      sha256: '7c8a392659ae2a7a68cc7a3ebee3c7f839710d5cb33c5c5312a783e551b999cf',
    },
  },
} as const

export type AgentProxyReleaseKey = keyof typeof AGENT_PROXY_RELEASE.assets

export interface PinnedAgentProxyAsset {
  readonly version: string
  readonly key: AgentProxyReleaseKey
  readonly name: string
  readonly sha256: string
  readonly url: string
  readonly executableName: string
}

export interface AgentProxyInstallation {
  readonly asset: PinnedAgentProxyAsset
  readonly binaryPath: string
  readonly releaseDirectory: string
}

export class AgentProxyChecksumError extends Error {
  constructor(
    message = 'CLIProxy release checksum mismatch; refusing to install the downloaded bytes',
  ) {
    super(message)
    this.name = 'AgentProxyChecksumError'
  }
}

export function pinnedAgentProxyAsset(
  platform: NodeJS.Platform = process.platform,
  architecture: string = process.arch,
): PinnedAgentProxyAsset {
  const key = `${platform}/${architecture}` as AgentProxyReleaseKey
  const asset = AGENT_PROXY_RELEASE.assets[key]
  if (asset === undefined) {
    throw new Error(
      `ocbox agent connect does not support ${platform}/${architecture}; supported releases are ` +
        `${Object.keys(AGENT_PROXY_RELEASE.assets).join(', ')}`,
    )
  }
  const name = `CLIProxyAPI_${AGENT_PROXY_RELEASE.version}_${asset.suffix}`
  return {
    version: AGENT_PROXY_RELEASE.version,
    key,
    name,
    sha256: asset.sha256,
    url:
      `https://github.com/router-for-me/CLIProxyAPI/releases/download/` +
      `v${AGENT_PROXY_RELEASE.version}/${name}`,
    executableName: platform === 'win32' ? 'cli-proxy-api.exe' : 'cli-proxy-api',
  }
}

export function agentProxyInstallation(
  paths: AgentProxyPaths,
  asset = pinnedAgentProxyAsset(),
): AgentProxyInstallation {
  const releaseDirectory = join(
    paths.rootDirectory,
    'releases',
    asset.version,
    asset.key.replace('/', '-'),
  )
  return { asset, binaryPath: join(releaseDirectory, asset.executableName), releaseDirectory }
}

async function sha256File(path: string): Promise<Buffer> {
  const hash = createHash('sha256')
  const handle = await open(path, 'r')
  try {
    for await (const chunk of handle.createReadStream()) hash.update(chunk as Buffer)
  } finally {
    await handle.close()
  }
  return hash.digest()
}

function sameDigest(actual: Buffer, expectedHex: string): boolean {
  const expected = Buffer.from(expectedHex, 'hex')
  return expected.length === actual.length && timingSafeEqual(actual, expected)
}

async function installedBinaryIsValid(installation: AgentProxyInstallation): Promise<boolean> {
  try {
    const binaryMetadata = await lstat(installation.binaryPath)
    if (!binaryMetadata.isFile() || binaryMetadata.isSymbolicLink()) {
      throw new AgentProxyChecksumError('The installed CLIProxy binary is not a regular file')
    }
    const integrity: unknown = JSON.parse(
      await readFile(join(installation.releaseDirectory, 'integrity.json'), 'utf8'),
    )
    if (
      integrity === null ||
      typeof integrity !== 'object' ||
      !('binarySha256' in integrity) ||
      typeof integrity.binarySha256 !== 'string' ||
      !('archiveSha256' in integrity) ||
      integrity.archiveSha256 !== installation.asset.sha256
    ) {
      throw new AgentProxyChecksumError('The installed CLIProxy integrity record is invalid')
    }
    if (!sameDigest(await sha256File(installation.binaryPath), integrity.binarySha256)) {
      throw new AgentProxyChecksumError(
        'Installed CLIProxy binary checksum mismatch; refusing to execute it',
      )
    }
    return true
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return false
    }
    throw error
  }
}

export type AgentProxyArchiveExtractor = (
  archivePath: string,
  destinationDirectory: string,
  asset: PinnedAgentProxyAsset,
) => Promise<void>

async function extractWithSystemTar(
  archivePath: string,
  destinationDirectory: string,
  asset: PinnedAgentProxyAsset,
): Promise<void> {
  try {
    // Windows 10+, macOS and Linux provide tar; the Windows build is bsdtar and
    // can read the release zip. argv (never a shell command) names one flat member.
    await execFileAsync(
      'tar',
      [
        asset.name.endsWith('.tar.gz') ? '-xzf' : '-xf',
        archivePath,
        '-C',
        destinationDirectory,
        asset.executableName,
      ],
      { timeout: 30_000, windowsHide: true },
    )
  } catch {
    throw new Error('The verified CLIProxy archive could not be extracted with the system tar tool')
  }
}

export interface EnsureAgentProxyInstalledOptions {
  readonly platform?: NodeJS.Platform | undefined
  readonly architecture?: string | undefined
  readonly fetch?: typeof fetch | undefined
  readonly extract?: AgentProxyArchiveExtractor | undefined
  readonly signal?: AbortSignal | undefined
  readonly stateDirectory?: string | undefined
  readonly paths?: AgentProxyPaths | undefined
}

async function downloadAndVerify(
  installation: AgentProxyInstallation,
  options: EnsureAgentProxyInstalledOptions,
): Promise<void> {
  const fetchPort = options.fetch ?? fetch
  const response = await fetchPort(installation.asset.url, {
    headers: { Accept: 'application/octet-stream', 'User-Agent': 'ocbox-cli' },
    redirect: 'follow',
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }).catch(() => {
    throw new Error(`Could not download CLIProxy ${installation.asset.version}`)
  })
  if (!response.ok || response.body === null) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`Could not download CLIProxy ${installation.asset.version}`)
  }
  const archivePath = join(installation.releaseDirectory, installation.asset.name)
  const hash = createHash('sha256')
  let total = 0
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(archivePath, 'wx', 0o600)
    for await (const chunk of response.body) {
      const bytes = chunk as Uint8Array
      total += bytes.byteLength
      if (total > MAX_ARCHIVE_BYTES) throw new Error('The CLIProxy release archive is too large')
      hash.update(bytes)
      await handle.write(bytes)
    }
  } finally {
    await handle?.close()
    await response.body.cancel().catch(() => undefined)
  }
  if (!sameDigest(hash.digest(), installation.asset.sha256)) throw new AgentProxyChecksumError()
  if (options.signal?.aborted === true) {
    throw new Error('CLIProxy installation was cancelled')
  }
}

/** Downloads, verifies and atomically installs one pinned host release. */
export async function ensureAgentProxyInstalled(
  stateDirectoryOrOptions: string | EnsureAgentProxyInstalledOptions,
): Promise<AgentProxyInstallation> {
  const options =
    typeof stateDirectoryOrOptions === 'string'
      ? { stateDirectory: stateDirectoryOrOptions }
      : stateDirectoryOrOptions
  const paths =
    options.paths ??
    resolveAgentProxyPaths(
      options.stateDirectory ??
        (() => {
          throw new TypeError('An agent proxy state directory is required')
        })(),
    )
  const installation = agentProxyInstallation(
    paths,
    pinnedAgentProxyAsset(
      options.platform ?? process.platform,
      options.architecture ?? process.arch,
    ),
  )
  const lock = new ExclusiveFileLock({
    createCancelledError: () => new Error('CLIProxy installation was cancelled'),
    createTimeoutError: () => new Error('Another CLIProxy installation is taking too long'),
    timeoutMilliseconds: 120_000,
  })
  await lock.withLock(`${installation.releaseDirectory}.install.lock`, options.signal, async () => {
    if (await installedBinaryIsValid(installation)) return
    await rm(installation.releaseDirectory, { recursive: true, force: true })
    const parent = dirname(installation.releaseDirectory)
    await mkdir(parent, { recursive: true, mode: 0o700 })
    const staging = await mkdtemp(join(parent, '.install-'))
    try {
      // Use a separate staging directory name for the download/extraction, then
      // publish it under the canonical name with one rename.
      const stagingInstallation = { ...installation, releaseDirectory: staging }
      await downloadAndVerify(
        { ...stagingInstallation, binaryPath: join(staging, installation.asset.executableName) },
        options,
      )
      await (options.extract ?? extractWithSystemTar)(
        join(staging, installation.asset.name),
        staging,
        installation.asset,
      )
      const stagedBinary = join(staging, installation.asset.executableName)
      const metadata = await lstat(stagedBinary)
      if (!metadata.isFile() || metadata.isSymbolicLink()) {
        throw new AgentProxyChecksumError(
          'The verified CLIProxy archive did not contain a regular binary',
        )
      }
      if (process.platform !== 'win32') await chmod(stagedBinary, 0o700)
      const binarySha256 = (await sha256File(stagedBinary)).toString('hex')
      await writeFile(
        join(staging, 'integrity.json'),
        `${JSON.stringify({ archiveSha256: installation.asset.sha256, binarySha256 })}\n`,
        { mode: 0o600 },
      )
      await rm(join(staging, installation.asset.name), { force: true })
      await rename(staging, installation.releaseDirectory)
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
    }
  })
  return installation
}
