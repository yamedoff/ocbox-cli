const NAMES = [
  'run',
  'push',
  'pull',
  'use',
  'create',
  'ls',
  'open',
  'stop',
  'pause',
  'rm',
  'login',
  'logout',
  'mcp',
  'ssh',
  'claude',
  'codex',
] as const

export type VerbName = (typeof NAMES)[number]

export function isVerb(name: string | undefined): name is VerbName {
  return NAMES.some((known) => known === name)
}
