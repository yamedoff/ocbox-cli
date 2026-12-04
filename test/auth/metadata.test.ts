import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AuthMetadataStore,
  AuthMetadataSchema,
  isPersistableAuthMetadata,
  UnsafeAuthMetadataError,
} from '../../src/auth/metadata.js'

const directories: string[] = []

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ocbox-auth-metadata-'))
  directories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })))
})

function metadata(issuer = 'https://api.example.test') {
  return AuthMetadataSchema.parse({
    clientId: 'ocb_cli',
    expiresAt: null,
    identity: { accountId: 'default', kind: 'hosted-oauth', provider: 'ocbox' },
    issuer,
    schemaVersion: 1,
    scopes: ['source:read'],
    updatedAt: '2026-09-11T12:00:00.000Z',
  })
}

describe('AuthMetadataStore', () => {
  it('saves, loads, and round-trips metadata without secret material', async () => {
    const store = new AuthMetadataStore(join(await temporaryDirectory(), 'auth.json'))
    await expect(store.load()).resolves.toBeNull()
    await store.save(metadata())
    await expect(store.load()).resolves.toMatchObject({ issuer: 'https://api.example.test' })
    await store.clear()
    await expect(store.load()).resolves.toBeNull()
  })

  it('reports cleared only after absence is confirmed, and is idempotent', async () => {
    const directory = await temporaryDirectory()
    const path = join(directory, 'auth.json')
    const store = new AuthMetadataStore(path)
    await store.save(metadata())
    await store.clear()
    // Absence is confirmed: a subsequent load sees no metadata, and a second
    // clear on a missing file is a no-op success rather than a swallowed
    // Windows sharing violation.
    await expect(store.load()).resolves.toBeNull()
    await expect(store.clear()).resolves.toBeUndefined()
    await expect(store.load()).resolves.toBeNull()
  })

  it('ignores a stale temporary file when confirming cleared state', async () => {
    const directory = await temporaryDirectory()
    const path = join(directory, 'auth.json')
    await writeFile(`${path}.tmp.1234.nonce`, 'garbage', 'utf8')
    const store = new AuthMetadataStore(path)
    await expect(store.clear()).resolves.toBeUndefined()
    await expect(store.load()).resolves.toBeNull()
  })

  it('rejects metadata containing sensitive material on save', async () => {
    const store = new AuthMetadataStore(join(await temporaryDirectory(), 'auth.json'))
    const unsafe = { ...metadata(), issuer: 'https://x.test' } as { issuer: string }
    unsafe.issuer = 'password=supersecret'
    await expect(store.save(AuthMetadataSchema.parse(unsafe))).rejects.toBeTruthy()
  })

  /**
   * A host path in a URL's query or fragment is still a host path (fix round
   * 5). It must be refused on save and refused on load, exactly as a bare
   * path is; before the round, both guards let these through.
   */
  it.each([
    'https://api.example.test/x?path=C:\\Users\\Ada',
    'https://api.example.test/v1/sizes#aC:\\Users\\Ada',
    'https://api.example.test/a?b=C:/Users/Ada',
    'https://api.example.test/view?next=/home/ada',
    'https://api.example.test/x?u=ftp://files/x',
    'http://?\\\\&\\',
    'http://?\\\\FILESERVER&share\\secret',
  ])('refuses to persist a URL whose query or fragment names a path: %s', async (issuer) => {
    const candidate = AuthMetadataSchema.parse({ ...metadata(), issuer })
    expect(isPersistableAuthMetadata(candidate)).toBe(false)

    const path = join(await temporaryDirectory(), 'auth.json')
    const store = new AuthMetadataStore(path)
    await expect(store.save(candidate)).rejects.toBeInstanceOf(UnsafeAuthMetadataError)
    // Nothing was written, so a later load reads no metadata at all.
    await expect(store.load()).resolves.toBeNull()
  })

  it.each([
    'https://api.example.test/x?path=C:\\Users\\Ada',
    'http://?\\\\&\\',
    'http://?\\\\FILESERVER&share\\secret',
  ])('loads such metadata only as a refusal, never as a value: %s', async (issuer) => {
    // A document written by an older build (or edited by hand) is refused on
    // load the same way it is refused on save.
    const path = join(await temporaryDirectory(), 'auth.json')
    const document = { ...metadata(), issuer }
    await writeFile(path, `${JSON.stringify(document)}\n`, 'utf8')
    await expect(new AuthMetadataStore(path).load()).rejects.toBeInstanceOf(UnsafeAuthMetadataError)
  })

  it('still persists a URL whose query value is a nested hosted page', async () => {
    // The round must not turn an ordinary hosted link into a refusal.
    const issuer = 'https://api.example.test/view?u=https://other.example/cb'
    const candidate = AuthMetadataSchema.parse({ ...metadata(), issuer })
    expect(isPersistableAuthMetadata(candidate)).toBe(true)
    const store = new AuthMetadataStore(join(await temporaryDirectory(), 'auth.json'))
    await expect(store.save(candidate)).resolves.toBeUndefined()
    await expect(store.load()).resolves.toMatchObject({ issuer })
  })
})
