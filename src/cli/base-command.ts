import { recordLocalAuthFailure } from '../auth/diagnostics.js'
import { createInterface } from 'node:readline/promises'
import { Command, Flags } from '@oclif/core'
import type { OutputWriter } from '../output/index.js'
import {
  createOutputWriter,
  hostedRuntimeFlags,
  resolveStateDirectory,
  type RuntimeFlags,
} from './runtime.js'

export const runtimeFlags = {
  ...hostedRuntimeFlags,
  config: Flags.string({ description: 'Path to opencloudbox.toml' }),
  json: Flags.boolean({ description: 'Emit one stable JSON envelope' }),
  jsonl: Flags.boolean({ description: 'Emit one compact JSON envelope per line' }),
  'no-color': Flags.boolean({ description: 'Disable ANSI color' }),
  'state-dir': Flags.string({ description: 'Override the host-local state directory' }),
}

/**
 * Asks one yes/no question on a terminal. Pipes, redirects and CI are not
 * terminals, so they answer "no" instead of hanging on a prompt nobody sees;
 * the caller then refuses and names the flag that confirms explicitly.
 */
export async function confirmOnTty(question: string): Promise<boolean> {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return false
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await prompt.question(question)).trim().toLowerCase() === 'y'
  } finally {
    prompt.close()
  }
}

/**
 * Fields a command adds to its one envelope after redaction. `ocbox update`
 * uses it for restore instructions that name host paths, which the redactor
 * would otherwise turn into `[LOCAL_PATH]`. The same fields go on whichever
 * envelope the run writes, the result or the typed error, so `--json` stays
 * one document either way.
 */
export interface EnvelopeExtras {
  readonly data?: Readonly<Record<string, unknown>> | undefined
}

/** Shared output/error boundary for product commands. */
export abstract class OcboxCommand extends Command {
  protected async emitResult<Result>(
    flags: RuntimeFlags,
    name: string,
    humanMessage: (result: Result) => string,
    action: () => Promise<Result>,
    extras: () => EnvelopeExtras = () => ({}),
  ): Promise<void> {
    const writer = this.writerFor(flags)
    try {
      const result = await action()
      const data = extras().data
      writer.result(name, result, {
        humanMessage: humanMessage(result),
        ...(data === undefined ? {} : { verbatimData: data }),
      })
    } catch (error) {
      if (name.startsWith('auth.')) {
        try {
          await recordLocalAuthFailure(resolveStateDirectory(flags), error)
        } catch {
          /* Preserve the original error if local diagnostics are unavailable. */
        }
      }
      const data = extras().data
      writer.error(error, 'error', data === undefined ? {} : { verbatimData: data })
      process.exitCode = 1
    }
  }

  /** Shared writer so streaming commands can emit events before their result. */
  protected writerFor(flags: RuntimeFlags): OutputWriter {
    return createOutputWriter(flags, { stdout: process.stdout, stderr: process.stderr })
  }

  protected abortOnInterrupt(): { readonly signal: AbortSignal; readonly dispose: () => void } {
    const controller = new AbortController()
    const abort = () => controller.abort()
    process.once('SIGINT', abort)
    return { signal: controller.signal, dispose: () => process.removeListener('SIGINT', abort) }
  }
}
