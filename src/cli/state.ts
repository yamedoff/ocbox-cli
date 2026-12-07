import { resolve } from 'node:path'
import { resolveConfigurationValue } from '../config/index.js'
import { resolveCurrentPlatformPaths } from '../platform/index.js'

export interface RuntimeFlags {
  readonly 'api-url'?: string | undefined
  readonly project?: string | undefined
  readonly provider?: string | undefined
  readonly cpu?: number | undefined
  readonly memory?: number | undefined
  readonly image?: string | undefined
  readonly region?: string | undefined
  readonly runtime?: string | undefined
  readonly size?: string | undefined
  readonly lifetime?: number | undefined
  readonly config?: string | undefined
  readonly json?: boolean | undefined
  readonly jsonl?: boolean | undefined
  readonly 'no-color'?: boolean | undefined
  readonly 'state-dir'?: string | undefined
}

export function resolveStateDirectory(
  flags: RuntimeFlags,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  // CLI flag > environment > platform default, resolved through the single
  // documented precedence helper so runtime and config resolution cannot drift.
  // The project file has no state-directory field, so that layer is absent.
  const resolved = resolveConfigurationValue({
    flag: flags['state-dir'],
    // Environment is an index signature; bracket access is required by TypeScript.
    // biome-ignore lint/complexity/useLiteralKeys: see explanation above
    environment: environment['OCBOX_STATE_DIR'],
    defaultValue: resolveCurrentPlatformPaths(environment).stateDirectory,
    parseEnvironment: (value) => value,
    environmentName: 'OCBOX_STATE_DIR',
  })
  return resolve(resolved.value)
}
