import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

/** The text from `## <title>` up to (but not including) the next level-two heading. */
function section(readme: string, title: string): string {
  const heading = new RegExp(`^## ${title}$`, 'm').exec(readme)
  if (heading === null) throw new Error(`README.md has no "## ${title}" section`)
  const start = heading.index + heading[0].length
  const end = readme.indexOf('\n## ', start)
  return readme.slice(start, end === -1 ? undefined : end)
}

describe('README privacy section', () => {
  it('names both switches, the project setting, and the precedence', async () => {
    const readme = await readFile(join(repoRoot, 'README.md'), 'utf8')
    const privacy = section(readme, 'Privacy and telemetry')

    expect(privacy).toMatch(/sends no telemetry/i)
    expect(privacy).toContain('DO_NOT_TRACK=1')
    expect(privacy).toContain('OCBOX_TELEMETRY=0')
    expect(privacy).toContain('[privacy]')
    expect(privacy).toContain('background = false')
    // The precedence list must put the shared standard variable first.
    const order = ['DO_NOT_TRACK', 'OCBOX_TELEMETRY', '[privacy] background = false']
    const positions = order.map((name) => privacy.indexOf(name))
    expect(positions.every((index) => index !== -1)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
  })

  it('states that the switch never turns off a command the user asked for', async () => {
    const readme = await readFile(join(repoRoot, 'README.md'), 'utf8')
    const privacy = section(readme, 'Privacy and telemetry')

    expect(privacy).toMatch(/ocbox update --check/)
    expect(privacy).toMatch(/never turns off the command/i)
    expect(privacy).toMatch(/version gate/i)
  })
})
