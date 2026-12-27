import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Every request the program makes must be one the hosted service publishes. */
const contract = readFileSync('openapi/openapi.yaml')
const { sha256 } = JSON.parse(readFileSync('openapi/PROVENANCE.json', 'utf8'))
if (createHash('sha256').update(contract).digest('hex') !== sha256)
  throw new Error('openapi/openapi.yaml is not the file openapi/PROVENANCE.json describes')

const published = new Set()
let path = ''
for (const line of contract.toString('utf8').split('\n')) {
  path = /^ {2}\/(\S+):$/u.exec(line)?.[1] ?? path
  const method = /^ {4}(get|post|put|patch|delete):$/u.exec(line)?.[1]
  if (method !== undefined) published.add(`${method.toUpperCase()} ${shape(path)}`)
}

const made = new Set()
for (const name of readdirSync('src', { recursive: true })) {
  if (!name.endsWith('.ts')) continue
  const source = readFileSync(join('src', name), 'utf8')
  const calls = source.matchAll(/\.(?:call|live)(?:<.+>)?\(\s*'([A-Z]+)',\s*['`]([^'`]+)['`]/gu)
  for (const [, method, address] of calls) made.add(`${method} ${shape(address)}`)
  for (const [, address] of source.matchAll(/\ball(?:<.+>)?\(api, '([^']+)'/gu))
    made.add(`GET ${shape(address)}`)
  for (const [, address] of source.matchAll(/new URL\('(auth\/[^']+)'/gu))
    made.add(`${address.endsWith('/authorize') ? 'GET' : 'POST'} ${address}`)
}

/** `sessions/${box}` and `sessions/{sessionId}` are the same place. */
function shape(address) {
  return address.replace(/\?.*$/su, '').replace(/\$?\{[^}]+\}/gu, '*')
}

// The helper that reads page after page gets its address from the calls found above.
made.delete('GET *')
const unknown = [...made].filter((request) => !published.has(request))
if (unknown.length > 0 || made.size < 10)
  throw new Error(
    `Not in the published contract: ${unknown.join(', ') || 'found too few requests'}`,
  )
console.log(`The ${made.size} requests this program makes are in the published contract`)
