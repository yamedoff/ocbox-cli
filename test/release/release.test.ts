import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OcboxError } from '../../src/errors/index.js'
import {
  fetchReleaseAsset,
  latestReleaseVersion,
  resolveReleaseSource,
  type ReleaseSource,
} from '../../src/release/release.js'
import { RELEASE_BASE_URL } from '../../src/release/source.js'

const directories: string[] = []

async function workDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ocbox-release-test-'))
  directories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

function assetResponse(url: string, body = 'asset bytes'): Response {
  const response = new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/octet-stream' },
  })
  // `fetch` sets `url` to the final URL after redirects; a stub sets it here.
  Object.defineProperty(response, 'url', { value: url })
  return response
}

const GITHUB: ReleaseSource = { base: RELEASE_BASE_URL, kind: 'github' }

/**
 * The redirect targets are the ones the real chain uses today: a public
 * release asset answers `github.com` with 302 to a timed URL on
 * `release-assets.githubusercontent.com`, which `curl -sI -L` shows.
 */
describe('release asset downloads follow only known redirects', () => {
  it('follows the GitHub release-asset redirect to the assets host', async () => {
    const directory = await workDirectory()
    const destination = join(directory, 'ocbox-0.2.0.tgz')
    const finalUrl =
      'https://release-assets.githubusercontent.com/github-production-release-asset/1/2?sp=r'
    const fetch = vi.fn(async (input: string | URL | Request) =>
      assetResponse(finalUrl, `for ${String(input)}`),
    )

    await fetchReleaseAsset(GITHUB, 'ocbox-0.2.0.tgz', destination, { fetch })

    expect(await readFile(destination, 'utf8')).toContain(
      '/releases/latest/download/ocbox-0.2.0.tgz',
    )
  })

  it('accepts the legacy objects host and a same-origin answer', async () => {
    const directory = await workDirectory()
    for (const finalUrl of [
      'https://objects.githubusercontent.com/github-production-release-asset/x',
      `${RELEASE_BASE_URL}/ocbox-0.2.0.tgz`,
    ]) {
      const destination = join(directory, `asset-${Math.random().toString(16).slice(2)}`)
      await fetchReleaseAsset(GITHUB, 'ocbox-0.2.0.tgz', destination, {
        fetch: vi.fn(async () => assetResponse(finalUrl)),
      })
      expect((await stat(destination)).isFile()).toBe(true)
    }
  })

  it('refuses a redirect to an unrelated host and writes nothing', async () => {
    const directory = await workDirectory()
    const destination = join(directory, 'ocbox-0.2.0.tgz')
    const fetch = vi.fn(async () => assetResponse('https://cdn.example.test/ocbox-0.2.0.tgz'))

    const error = await fetchReleaseAsset(GITHUB, 'ocbox-0.2.0.tgz', destination, {
      fetch,
    }).catch((failure: unknown) => failure)

    expect(error).toBeInstanceOf(OcboxError)
    expect((error as OcboxError).code).toBe('PROVIDER_UNAVAILABLE')
    expect((error as OcboxError).message).toContain('Refusing to download ocbox-0.2.0.tgz')
    // The message names the host, never the URL: the error schema reads the
    // `s:/` inside `https://` as a local drive path.
    expect((error as OcboxError).message).toContain('the host cdn.example.test')
    expect((error as OcboxError).message).toContain('known GitHub release-asset host')
    expect((error as OcboxError).message).not.toContain('https://')
    await expect(stat(destination)).rejects.toThrow()
  })

  it('refuses any cross-origin redirect from a configured mirror', async () => {
    const directory = await workDirectory()
    const destination = join(directory, 'ocbox-0.2.0.tgz')
    const mirror: ReleaseSource = { base: 'https://mirror.example.test/ocbox', kind: 'mirror' }
    // Even a GitHub asset host is not a legitimate target for a mirror.
    const fetch = vi.fn(async () => assetResponse('https://release-assets.githubusercontent.com/x'))

    await expect(
      fetchReleaseAsset(mirror, 'ocbox-0.2.0.tgz', destination, { fetch }),
    ).rejects.toThrow(/Refusing to download/)
    await expect(stat(destination)).rejects.toThrow()
  })

  it('treats a GitHub tag URL base as github and allows the asset hosts', async () => {
    const directory = await workDirectory()
    const destination = join(directory, 'ocbox-0.2.0.tgz')
    const tagBase = 'https://github.com/someone/ocbox-fork/releases/download/v0.2.0'
    const source = await resolveReleaseSource({ OCBOX_RELEASE_BASE: tagBase })
    expect(source).toEqual({ base: tagBase, kind: 'github' })
    // GitHub redirects a tag asset exactly like the latest one.
    await fetchReleaseAsset(source, 'ocbox-0.2.0.tgz', destination, {
      fetch: vi.fn(async () =>
        assetResponse(
          'https://release-assets.githubusercontent.com/github-production-release-asset/9',
        ),
      ),
    })
    expect((await stat(destination)).isFile()).toBe(true)
  })

  it('takes the version of a tag URL from the tag and asks GitHub for the alias', async () => {
    const tagVersion = await latestReleaseVersion(
      await resolveReleaseSource({
        OCBOX_RELEASE_BASE: 'https://github.com/someone/ocbox-fork/releases/download/v0.2.0',
      }),
    )
    expect(tagVersion).toBe('0.2.0')

    const alias = await resolveReleaseSource({
      OCBOX_RELEASE_BASE: 'https://github.com/someone/ocbox-fork/releases/latest/download',
    })
    expect(alias.kind).toBe('github')
    const requested: string[] = []
    const fetch = vi.fn(async (input: string | URL | Request) => {
      requested.push(String(input))
      return new Response(JSON.stringify({ tag_name: 'v0.3.0' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    expect(await latestReleaseVersion(alias, { fetch })).toBe('0.3.0')
    // The alias names another repository, so its own API answers, not the
    // canonical one.
    expect(requested).toEqual(['https://api.github.com/repos/someone/ocbox-fork/releases/latest'])
  })

  it('keeps a non-GitHub base on the same-origin rule even if it spells "github"', async () => {
    for (const base of [
      'https://github.example.test/owner/repo/releases/download/v0.2.0',
      'http://github.com/owner/repo/releases/download/v0.2.0',
      'https://github.com.evil.test/owner/repo/releases/download/v0.2.0',
    ]) {
      const source = await resolveReleaseSource({ OCBOX_RELEASE_BASE: base })
      expect(source.kind).toBe('mirror')
      const directory = await workDirectory()
      await expect(
        fetchReleaseAsset(source, 'ocbox-0.2.0.tgz', join(directory, 'x.tgz'), {
          fetch: vi.fn(async () =>
            assetResponse('https://release-assets.githubusercontent.com/github-production/x'),
          ),
        }),
      ).rejects.toThrow(/Refusing to download/)
    }
  })

  it('follows an in-origin redirect from a mirror', async () => {
    const directory = await workDirectory()
    const destination = join(directory, 'ocbox-0.2.0.tgz')
    const mirror: ReleaseSource = { base: 'https://mirror.example.test/ocbox', kind: 'mirror' }
    await fetchReleaseAsset(mirror, 'ocbox-0.2.0.tgz', destination, {
      fetch: vi.fn(async () => assetResponse('https://mirror.example.test/ocbox/ocbox-0.2.0.tgz')),
    })
    expect((await stat(destination)).isFile()).toBe(true)
  })
})
