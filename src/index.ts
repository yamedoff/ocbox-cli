#!/usr/bin/env node
import nodeModule from 'node:module'
import manifest from '../package.json' with { type: 'json' }
import { resolveCurrentPlatformPaths } from './platform/paths.js'
import { HELP } from './verbs/help.js'
import { isVerb } from './verbs/names.js'

process.exitCode = await main(process.argv.slice(2))

async function main([verb, ...args]: readonly string[]): Promise<number> {
  if (isVerb(verb)) {
    keepCompiledCode()
    const { runVerb } = await import('./verbs/main.js')
    return runVerb(verb, args)
  }
  switch (verb) {
    case '--version':
    case '-v':
      process.stdout.write(
        `${manifest.name}/${manifest.version} ${process.platform}-${process.arch} node-${process.version}\n`,
      )
      return 0
    case undefined:
    case '--help':
    case '-h':
    case 'help':
      process.stdout.write(HELP)
      return 0
    default:
      process.stderr.write(`ocbox: there is no command \`${verb}\`\n\n${HELP}`)
      return 2
  }
}

/**
 * Lets Node keep the compiled form of this program in the user's own cache folder, so the next
 * command starts faster. Node's default is the shared temporary folder, where others can write.
 */
function keepCompiledCode(): void {
  try {
    const { cacheDirectory } = resolveCurrentPlatformPaths()
    // Node 22.0 does not have it yet.
    nodeModule.enableCompileCache?.(
      process.env['NODE_COMPILE_CACHE'] ?? `${cacheDirectory}/compiled`,
    )
  } catch {
    // Never a reason for a command to fail.
  }
}
