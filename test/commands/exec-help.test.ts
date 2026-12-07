import { describe, expect, it } from 'vitest'
import Exec, { executionTokens, hostedExecutionIdForSandbox } from '../../src/commands/exec.js'
import Pause from '../../src/commands/pause.js'
import SyncDiff from '../../src/commands/sync/diff.js'
import SyncPull from '../../src/commands/sync/pull.js'
import SyncRecover from '../../src/commands/sync/recover.js'
import type { LifecycleProjectState } from '../../src/lifecycle/index.js'

function flagDescription(
  Command: { readonly flags: Record<string, unknown> },
  flag: string,
): string {
  const definition = Command.flags[flag] as { readonly description?: string } | undefined
  return definition?.description ?? ''
}

describe('exec help', () => {
  it('shows the argv placeholder and the workspace default in the description', () => {
    expect(Exec.usage).toBe('exec [flags] -- <command> [args...]')
    const lines = (Exec.description ?? '').split('\n')
    expect(lines[0]).toContain('ocbox exec -- npm test')
    expect(Exec.description).toContain("box's workspace folder")
    expect(Exec.description).toContain('ocbox sync push')
  })

  it('resolves the hosted execution ID recorded for the local Sandbox', () => {
    const mappings = {
      scope: {
        sandbox: { lastExecutionId: 'exec_hosted', lastLocalExecutionId: 'exec_local' },
        other: { lastExecutionId: 'exec_other' },
      },
    } as unknown as LifecycleProjectState['hostedMappings']
    expect(hostedExecutionIdForSandbox(mappings, 'sandbox')).toBe('exec_hosted')
    expect(hostedExecutionIdForSandbox(mappings, 'missing')).toBeUndefined()
    expect(hostedExecutionIdForSandbox(mappings, undefined)).toBeUndefined()
  })

  it('consumes both API URL flag forms before -- and preserves remote argv', () => {
    expect(
      executionTokens([
        '--api-url',
        'https://api.example.test',
        '--',
        'tool',
        '--api-url',
        'remote',
      ]),
    ).toEqual(['--', 'tool', '--api-url', 'remote'])
    expect(
      executionTokens(['--api-url=https://api.example.test', '--json', '--', 'tool', '--json']),
    ).toEqual(['--json', '--', 'tool', '--json'])
  })

  it('states the timeout unit with an example and hides the deprecated alias', () => {
    expect(flagDescription(Exec, 'timeout')).toContain('millisecond')
    expect(flagDescription(Exec, 'timeout')).toContain('Deprecated')
    expect(flagDescription(Exec, 'timeout')).toContain('--timeout 300000')
    expect((Exec.flags.timeout as { hidden?: boolean }).hidden).toBe(true)
    expect(flagDescription(Exec, 'timeout-seconds')).toContain('seconds')
    expect(flagDescription(Exec, 'timeout-seconds')).toContain('--timeout-seconds 300')
    expect(flagDescription(Exec, 'timeout-seconds')).toContain('timeoutSeconds')
  })
})

describe('hosted refusals in command help', () => {
  it('names the hosted refusal and the alternative for exec --cwd and --env', () => {
    for (const [flag, alternative] of [
      ['cwd', 'box workspace'],
      ['env', 'command or image'],
    ] as const) {
      const description = flagDescription(Exec, flag)
      expect(description).toContain('hosted service refuses this flag')
      expect(description).toContain(alternative)
    }
  })

  it('makes pause an alias of stop and says why', () => {
    expect(Pause.description).toContain('alias of `ocbox stop`')
    expect(Pause.description).toContain('no pause')
    expect(Pause.description).toContain('filesystem')
  })

  it('names the hosted refusal and the alternative for sync --remote-dir', () => {
    for (const Command of [SyncPull, SyncDiff, SyncRecover]) {
      const description = flagDescription(Command, 'remote-dir')
      expect(description).toContain('hosted service refuses this flag')
      expect(description).toContain('omit it')
    }
  })
})
