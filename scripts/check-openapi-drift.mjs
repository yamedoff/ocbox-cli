/**
 * Compares openapi/openapi.yaml with the service's own copy: they must be the same bytes.
 * The service's checks run this from a clean checkout, without installing anything:
 *
 *   node scripts/check-openapi-drift.mjs --canonical <path>
 *
 * Exits with 1 when they differ, and with 2 when the other copy cannot be read.
 */
import { readFileSync } from 'node:fs'

const [flag, path, ...rest] = process.argv.slice(2)
if (flag !== '--canonical' || path === undefined || rest.length > 0) {
  console.error('Usage: node scripts/check-openapi-drift.mjs --canonical <path>')
  process.exit(2)
}

let canonical
try {
  canonical = readFileSync(path)
} catch (error) {
  console.error(`Cannot read ${path}: ${error.message}`)
  process.exit(2)
}

const vendored = readFileSync(new URL('../openapi/openapi.yaml', import.meta.url))
if (!vendored.equals(canonical)) {
  const [ours, theirs] = [vendored, canonical].map((bytes) => bytes.toString('utf8').split('\n'))
  const at = theirs.findIndex((line, index) => line !== ours[index])
  const line = at === -1 ? theirs.length : at
  console.error(
    `openapi/openapi.yaml differs from ${path}, first at line ${line + 1}:\n` +
      `  here:  ${ours[line] ?? '(end of file)'}\n  there: ${theirs[line] ?? '(end of file)'}\n` +
      'Copy that file here and put its SHA-256 in openapi/PROVENANCE.json.',
  )
  process.exit(1)
}
console.log('openapi/openapi.yaml is the same as the service’s own copy.')
