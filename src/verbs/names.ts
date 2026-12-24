const NAMES = [
  'run',
  'pull',
  'use',
  'create',
  'ls',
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
