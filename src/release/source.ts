/**
 * Single source of truth for the public release location and asset names.
 * `install.sh`, `install.ps1`, and `ocbox update` must all agree on these
 * values; the install scripts cannot import TypeScript, so a test pins their
 * literals to this module.
 */
export const RELEASE_BASE_URL = 'https://github.com/yamedoff/ocbox-cli/releases/latest/download'
/** The tag-addressed release path: `.../releases/download/v0.2.0/`. */
export const RELEASE_DOWNLOAD_URL_PREFIX = 'https://github.com/yamedoff/ocbox-cli/releases/download'
export const LATEST_RELEASE_API_URL =
  'https://api.github.com/repos/yamedoff/ocbox-cli/releases/latest'
/**
 * Releases API root. The published-install gate reads exactly one release from
 * it (`/releases/tags/<tag>`); nothing may read `/releases/latest`, which names
 * whichever release is newest rather than the one under test.
 */
export const RELEASES_API_URL = 'https://api.github.com/repos/yamedoff/ocbox-cli/releases'
export const REPOSITORY_URL = 'https://github.com/yamedoff/ocbox-cli'
/** The install script the README's Install section pipes into `sh`. */
export const INSTALL_SCRIPT_URL =
  'https://raw.githubusercontent.com/yamedoff/ocbox-cli/main/install.sh'
/** The PowerShell install script the README's Install section pipes into `iex`. */
export const INSTALL_POWERSHELL_URL =
  'https://raw.githubusercontent.com/yamedoff/ocbox-cli/main/install.ps1'
export const CHECKSUM_FILE_NAME = 'SHA256SUMS'
/** The version file a mirror serves and the default base publishes. */
export const LATEST_FILE_NAME = 'LATEST'
export const RELEASE_TARBALL_PREFIX = 'ocbox-'

/** `ocbox-<version>.tgz`, the name produced by scripts/pack-release.mjs. */
export function releaseTarballName(version: string): string {
  return `${RELEASE_TARBALL_PREFIX}${version}.tgz`
}

/**
 * The exactly three uploaded assets scripts/pack-release.mjs writes and
 * release.yml publishes. GitHub's own source archives are not uploaded
 * assets, so a fourth uploaded asset means the release differs from what the
 * installers expect.
 */
export function expectedReleaseAssetNames(version: string): readonly string[] {
  return [releaseTarballName(version), CHECKSUM_FILE_NAME, LATEST_FILE_NAME]
}
