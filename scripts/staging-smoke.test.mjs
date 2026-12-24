import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { journey } from './staging-smoke.mjs'

function attempt(run) {
  const project = mkdtempSync(join(tmpdir(), 'ocbox-smoke-test-'))
  const calls = []
  const box = (...args) => {
    calls.push(args.join(' '))
    if (args[0] === 'create' || args[0] === 'ls') return 'ses_1\n'
    if (args[0] === 'pull') cpSync(join(project, 'there.txt'), join(project, 'b.txt'))
    return args[0] === 'run' ? run(project, args[1]) : ''
  }
  try {
    journey(box, project)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
  return calls
}

test('the journey ends by deleting its box', () => {
  const calls = attempt((project, program) => {
    const text = readFileSync(join(project, 'a.txt'), 'utf8')
    if (program === 'cat') return text
    writeFileSync(join(project, 'there.txt'), text)
    return ''
  })
  assert.equal(calls.at(-1), 'rm ses_1')
})

test('it also deletes the box when a command gave the wrong answer', () => {
  let deleted = false
  const project = mkdtempSync(join(tmpdir(), 'ocbox-smoke-test-'))
  assert.throws(() =>
    journey((verb) => {
      deleted ||= verb === 'rm'
      return verb === 'create' ? 'ses_1\n' : 'wrong'
    }, project),
  )
  rmSync(project, { recursive: true, force: true })
  assert.ok(deleted)
})
