const NAMES = ['run'] as const

export type VerbName = (typeof NAMES)[number]

export function isVerb(name: string | undefined): name is VerbName {
  return NAMES.some((known) => known === name)
}
