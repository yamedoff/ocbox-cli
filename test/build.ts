import { build } from 'tsup'

export default async function buildProgram(): Promise<void> {
  await build({ silent: true })
}
