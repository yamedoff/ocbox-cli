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
export const REPOSITORY_URL = 'https://github.com/yamedoff/ocbox-cli'
/** The install script the README's Install section pipes into `sh`. */
export const INSTALL_SCRIPT_URL =
  'https://raw.githubusercontent.com/yamedoff/ocbox-cli/main/install.sh'
/** The PowerShell install script the README's Install section pipes into `iex`. */
export const INSTALL_POWERSHELL_URL =
  'https://raw.githubusercontent.com/yamedoff/ocbox-cli/main/install.ps1'
export const CHECKSUM_FILE_NAME = 'SHA256SUMS'
export const RELEASE_TARBALL_PREFIX = 'ocbox-'

/** `ocbox-<version>.tgz`, the name produced by scripts/pack-release.mjs. */
export function releaseTarballName(version: string): string {
  return `${RELEASE_TARBALL_PREFIX}${version}.tgz`
}
