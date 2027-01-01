import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { changesToSend } from '../../src/project/changes.js'
import { hashOf, scanProject } from '../../src/project/scan.js'
import { openBox } from '../../src/targets/box.js'
import { TargetError } from '../../src/targets/contract.js'

let home: string
let server: Server
let calls: string[]
let environment: Record<string, string>

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-changed-')))
  calls = []
  server = createServer((request, response) => {
    calls.push(`${request.method} ${request.url}`)
    request.resume()
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: { code: 'not_found', message: 'no' } }))
  })
  await new Promise<void>((resolve) => void server.listen(0, '127.0.0.1', resolve))
  environment = {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: home,
    XDG_STATE_HOME: home,
    OCBOX_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    OCBOX_TOKEN: 'given',
  }
})

afterEach(() => {
  server.closeAllConnections()
  server.close()
  rmSync(home, { recursive: true, force: true })
})

describe('a large push after the scan', () => {
  it('a file rewritten with the same length ends in a TargetError that says to run it again', async () => {
    const project = mkdtempSync(join(home, 'project-'))
    // Above the small-push limit, so the whole project goes in pieces.
    const before = Buffer.alloc(3 * 1024 * 1024, 0x61)
    const after = Buffer.alloc(before.length, 0x62)
    writeFileSync(join(project, 'a.bin'), before)
    const scan = await scanProject(project, new Map())
    const changes = changesToSend(scan, new Map(), false, project)
    writeFileSync(join(project, 'a.bin'), after)
    expect(hashOf(after)).not.toBe(scan.files.get('a.bin')?.hash)
    const box = await openBox('ses_1', { root: project, environment })
    const running = box.run({
      changes,
      command: 'echo hi',
      folder: '',
      known: false,
      signal: new AbortController().signal,
      applied: () => {},
      stdout: () => {},
      stderr: () => {},
    })
    await expect(running).rejects.toBeInstanceOf(TargetError)
    await expect(running).rejects.toThrow(/Run it again/)
    // The change was caught while cutting: nothing was sent and the command never started.
    expect(calls).toEqual([])
    await box.close()
  })
})
