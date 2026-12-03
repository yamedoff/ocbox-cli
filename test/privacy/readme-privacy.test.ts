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

  it('opens with one plain sentence naming what the switch stops and does not', async () => {
    const readme = await readFile(join(repoRoot, 'README.md'), 'utf8')
    const privacy = section(readme, 'Privacy and telemetry')

    expect(privacy).toMatch(/In one sentence: `DO_NOT_TRACK=1` stops/)
    expect(privacy).toMatch(/warm-session daemon/)
    expect(privacy).toMatch(/does not stop the\s+version check/)
    expect(privacy).toMatch(/explicit `ocbox update --check`/)
  })

  it('says the project-file switch governs the warm daemon only', async () => {
    const readme = await readFile(join(repoRoot, 'README.md'), 'utf8')
    const privacy = section(readme, 'Privacy and telemetry')

    expect(privacy).toMatch(/project-file switch governs the warm-session daemon only/i)
    expect(privacy).toMatch(/does not stop a daemon that is already\s+running/i)
  })

  it('qualifies the no-unneeded-request claim with the version check', async () => {
    const readme = await readFile(join(repoRoot, 'README.md'), 'utf8')
    const privacy = section(readme, 'Privacy and telemetry')

    // Markdown wraps paragraphs; compare with runs of whitespace collapsed.
    const flow = privacy.replace(/\s+/g, ' ')
    expect(flow).toContain(
      'makes no network request that the command you typed does not need, other than the version check described below',
    )
  })

  it('names the npm registry on a real update', async () => {
    const readme = await readFile(join(repoRoot, 'README.md'), 'utf8')
    const privacy = section(readme, 'Privacy and telemetry')

    expect(privacy).toMatch(/for a real `ocbox update` \(not `--check`\), the npm registry as well/)
  })
})
