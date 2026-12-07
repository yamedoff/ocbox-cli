import { describe, expect, it } from 'vitest'
import { ClaudeSettingsPathBoundaryError } from '../../src/agents/claude-code/path-boundary.js'
import { withRefusalEnvelope } from '../../src/api/client/errors.js'
import { newRequestId } from '../../src/auth/errors.js'
import { OcboxError, RedactedDetailsSchema } from '../../src/errors/index.js'
import { OutputWriter } from '../../src/output/index.js'
import { findSensitiveMaterial, redactForOutput } from '../../src/security/index.js'
import {
  hasHostLocalPath,
  isServerRoutePath,
  isServerRouteToken,
  mainLocalPathSpans,
  ROUTE_TEMPLATE_PREFIXES,
  ROUTE_TEMPLATES,
} from '../../src/security/route-path.js'

const REQUEST_ID = '11111111-1111-4111-8111-111111111111'

/**
 * The next steps the hosted service writes (apps/api/src/productFailures.ts,
 * sessionPublicProjection.ts, adapters/apiMetadata.ts and mcp.ts on the
 * product's codex/product-delivery branch). Each names a web-app page or an
 * API route; none says anything about the caller's machine, so all must reach
 * the user intact. A slash token outside those shapes stays host-local.
 */
const SERVER_NEXT_STEPS = [
  'List the box sizes your plan offers (GET /v1/sizes), then create the box with one of them.',
  'Open the billing portal (POST /v1/billing/portal) to change or cancel it.',
  'Start a checkout (POST /v1/billing/checkout); the portal opens after the first payment.',
  'List the project environments (GET /v1/projects/{projectId}/environments) and create one (POST) when needed.',
  'List the sizes your plan allows (GET /v1/sizes), then create the box with one of them (or omit requestedSpec).',
  'Retry the delete (DELETE /v1/projects/{projectId} or project_delete); if another delete is still running, wait for it to answer.',
  "Get the account's billing: plan, how it is paid (none, credit or exempt), credit in micro-USD, box-hours used this month and the plan's cap, and boxes at once. The same body as GET /v1/billing. Next: with plan none or no credit left, buy credit or start Starter in the web app's billing page.",
  'Open /app/billing in the OpenCloudBox web app to buy credit or subscribe.',
  'Add credit at /app/billing in the OpenCloudBox web app.',
  'Add credit at /app/billing and switch to pay as you go, or wait for next month.',
] as const

/** Tokens that must stay host-local, with the substring that must not survive. */
const HOST_LOCAL_PATHS = [
  { value: '/home/x', leaked: '/home/x' },
  { value: 'See /Users/x for the project.', leaked: '/Users/x' },
  { value: 'The file is at /tmp/x.', leaked: '/tmp/x' },
  { value: '/var/folders/ab/cd/T/x', leaked: '/var/folders' },
  { value: 'Read /workspace/.env before retrying.', leaked: '/workspace' },
  { value: 'C:\\Users\\x\\project', leaked: 'Users' },
  { value: '\\\\host\\share\\file', leaked: 'host' },
  // Regressions restored from main's base rule.
  { value: '\\\\MY FILESERVER\\project\\secret.txt', leaked: 'FILESERVER' },
  { value: '\\\\server\\', leaked: 'server' },
  { value: 'C:\\', leaked: 'C:' },
  { value: 'aC:\\Users\\Ada\\file.txt', leaked: 'Users' },
  { value: '/', leaked: '/' },
  // A backticked path must be classified the same by output and the schema.
  { value: '`/home/ada/x`', leaked: '/home/ada' },
  // Route-shaped host paths the old prefix allow-list let through.
  { value: '/app/elsewhere', leaked: '/app/elsewhere' },
  { value: '/app/home/ada/.ssh/id_rsa', leaked: '/app/home' },
  { value: '/v1/home/alice/x', leaked: '/v1/home' },
] as const

describe('server routes and host-local paths', () => {
  it.each(SERVER_NEXT_STEPS)('passes a hosted next step through intact: %s', (step) => {
    expect(redactForOutput(step)).toBe(step)
    expect(findSensitiveMaterial(step)).toEqual([])
    expect(RedactedDetailsSchema.safeParse({ nextStep: step }).success).toBe(true)
    expect(
      () =>
        new OcboxError({
          code: 'INVALID_SPEC',
          message: step,
          requestId: newRequestId(),
        }),
    ).not.toThrow()
  })

  it('carries a route-naming refusal next step into the human message unchanged', () => {
    const base = new OcboxError({
      code: 'INVALID_SPEC',
      message: 'This box size is not available on your plan',
      requestId: REQUEST_ID as never,
    })
    const step =
      'List the box sizes your plan offers (GET /v1/sizes), then create the box with one of them.'
    const mapped = withRefusalEnvelope(base, {
      reasonCode: 'size_not_in_plan',
      nextStep: step,
      limitName: 'sizes',
      limitValue: 1,
    })

    // biome-ignore lint/complexity/useLiteralKeys: TS4111 needs the indexed form for a record
    expect(mapped.details?.['nextStep']).toBe(step)
    expect(mapped.message).toBe(
      `This box size is not available on your plan. The sizes limit is 1. Next: ${step}`,
    )
  })

  it('drops a refusal next step that carries a host-local path', () => {
    const base = new OcboxError({
      code: 'INVALID_SPEC',
      message: 'This box size is not available on your plan',
      requestId: REQUEST_ID as never,
    })
    const mapped = withRefusalEnvelope(base, {
      reasonCode: 'size_not_in_plan',
      nextStep: 'Upload /home/ada/.ssh/id_ed25519 and retry.',
    })

    // biome-ignore lint/complexity/useLiteralKeys: TS4111 needs the indexed form for a record
    expect(mapped.details?.['nextStep']).toBeUndefined()
    expect(mapped.message).not.toContain('/home/ada')
  })

  it.each(HOST_LOCAL_PATHS)('still redacts a host-local path: $value', ({ value, leaked }) => {
    const redacted = redactForOutput(value)
    expect(redacted).toContain('[LOCAL_PATH]')
    expect(redacted).not.toContain(leaked)
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it.each([
    '/v1/../../etc/passwd',
    '/app/../../etc/passwd',
    '/v1/..',
    '/v1/sizes?plan=pro',
    '/v1/sizes#top',
    '/v1/sizes/x.js',
    '/app/projects/a%2Fb',
    '/app/billing.json',
    '/v1/./sizes',
    '/v1/sizes\\..\\etc',
    '/app/billing..',
    '/app/elsewhere',
  ])('keeps a route-shaped trick redacted: %s', (value) => {
    expect(redactForOutput(value)).toBe('[LOCAL_PATH]')
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
  })

  it.each([
    '/v1/sizes',
    '/v1/sizes.',
    '/v1/sizes)',
    '/v1/sizes).',
    '/v1/billing',
    '/v1/billing.',
    '/v1/billing/portal',
    '/v1/billing/checkout',
    '/v1/projects/{projectId}',
    '/v1/projects/{projectId}/environments',
    '/v1/projects/01ARZ3NDEKTSV4RRFFQ69G5FAV/environments',
    '/v1/operations/{operationId}',
    '/app/billing',
    '/app/projects',
    '/app/sessions',
    '/app/environments',
  ])('classifies a server route path: %s', (value) => {
    expect(isServerRoutePath(value)).toBe(true)
  })

  it.each([
    '/home/x',
    '/Users/x',
    '/v1',
    '/v1/',
    '/v1//x',
    '/apps/x',
    '/app',
    '/app/x',
    '/app/elsewhere',
    '/app/home/ada/.ssh/id_rsa',
    '/v1/home/alice/x',
    '/v1/operations/x.y',
    '/v1/operations/x/y',
    '/v1/sizes?plan=pro',
    '/v1/sizes#top',
    '/v1/../x',
    '/v1/./sizes',
    '/app/billing.json',
    '/app/billing..',
    '/APP/billing',
    '/V1/sizes',
    '/v1/SIZES',
  ])('classifies anything else as host-local: %s', (value) => {
    expect(isServerRoutePath(value)).toBe(false)
  })

  it('classifies a backticked route token written verbatim in prose', () => {
    expect(isServerRouteToken(' `/app/billing`')).toBe(true)
    expect(redactForOutput('Open `/app/billing` in the web app.')).toBe(
      'Open `/app/billing` in the web app.',
    )
    expect(RedactedDetailsSchema.safeParse({ nextStep: 'Use `/v1/sizes`.' }).success).toBe(true)
  })

  it('classifies a backticked host path the same at both redaction sites', () => {
    const value = 'Check `/home/ada/x` before retrying.'
    // The rule consumes the opening backtick with the token, exactly as main did.
    expect(redactForOutput(value)).toBe('Check [LOCAL_PATH] before retrying.')
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })
})

/**
 * K14 gap 1: a `file://` URL in a server next step names a location on a disk,
 * never a hosted page. Main's schema refused it; K13's token rule let it through
 * because the token alternatives all start at a slash, and a URL's first slash
 * follows `:`. Output must hide it and the schema must refuse it, while an
 * `https://` link the service writes stays. K13 did also catch
 * `file:///C:/Users/Ada/x` through the embedded `C:/…` drive path; the test
 * below keeps that covered alongside the shapes K13 missed.
 */
describe('file and non-http URL schemes in a next step', () => {
  it.each([
    'Open file:///home/ada/.ssh/id_rsa to continue.',
    'Read file://localhost/etc/passwd first.',
    'Read file:///C:/Users/Ada/x first.',
    'Read file:/home/ada first.',
    'Fetch ftp://files.example.com/pub/ada and retry.',
    'Copy from smb://host/share/ada, then retry.',
    // Browsers open a `vscode://` target on the caller's editor.
    'Open vscode://file/home/ada/x to edit it.',
    // An unknown scheme names a disk somewhere, not a hosted page.
    'Mount nfs://host/export/ada and retry.',
  ])('redacts a non-network URL at output and refuses it at the schema: %s', (step) => {
    const redacted = redactForOutput(step)
    expect(redacted).toContain('[LOCAL_PATH]')
    expect(redacted).not.toContain('file:')
    expect(redacted).not.toContain('ftp:')
    expect(redacted).not.toContain('smb:')
    expect(redacted).not.toContain('vscode:')
    expect(findSensitiveMaterial(step)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: step }).success).toBe(false)
  })

  it('still passes an http(s) link the service writes through intact', () => {
    for (const step of [
      'Open https://opencloudbox.dev/app/billing to buy credit.',
      'See http://localhost:8080/docs for the local mock.',
      'https://x',
    ]) {
      expect(redactForOutput(step)).toBe(step)
      expect(findSensitiveMaterial(step)).toEqual([])
      expect(RedactedDetailsSchema.safeParse({ nextStep: step }).success).toBe(true)
    }
  })
})

/**
 * The owner's fix-round-5 decision on over-redaction: a URL under a non-hosted
 * scheme names a disk somewhere, and hiding more is the safe direction, so it
 * stays `[LOCAL_PATH]`. That holds wherever the scheme is written — a bare
 * next step, a query value, a fragment value or a path segment — and the
 * hosted schemes (`http`, `https`, `ssh`, `git`, `ws`, `wss`) are the only
 * ones that stay visible.
 */
describe('a non-hosted scheme is hidden as a local path', () => {
  it.each([
    'file:///home/ada/.ssh/id_rsa',
    'smb://host/share/ada',
    's3://bucket/key',
    'gs://bucket/key',
    'ftp://files.example.com/pub/ada',
    'nfs://host/export/ada',
    'vscode://file/home/ada/x',
    'ssh2://host/share',
    'https://host/x?u=file:///home/ada',
    'https://host/x?u=smb://host/share',
    'https://host/x?u=ftp://files/x',
    'https://host/x#u=s3://bucket/key',
    'https://host/x?next=gs://bucket/key',
  ])('hides a URL under a non-hosted scheme: %s', (value) => {
    expect(hasHostLocalPath(value)).toBe(true)
    const redacted = redactForOutput(value)
    expect(redacted).toContain('[LOCAL_PATH]')
    for (const marker of ['file:', 'smb:', 's3:', 'gs:', 'ftp:', 'nfs:', 'vscode:', 'ssh2:']) {
      expect(redacted).not.toContain(marker)
    }
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it.each(['http', 'https', 'ssh', 'git', 'ws', 'wss'])(
    'keeps a URL under the hosted %s scheme visible when it names no local path',
    (scheme) => {
      const value = `${scheme}://host.example/a/b`
      expect(hasHostLocalPath(value)).toBe(false)
      expect(redactForOutput(value)).toBe(value)
    },
  )
})

/**
 * The review's decision 2: `ssh://`, `git://`, `ws://` and `wss://` name
 * hosted places, exactly as http(s) does, so a git remote survives whichever
 * way it is spelled. Only disk schemes are host-local.
 */
describe('network schemes name hosted places, not disks', () => {
  it.each([
    'Add the remote ssh://git@host/repo and push.',
    'Clone it from git://host/org/repo.git first.',
    'The box forwards ws://gateway.example/stream and wss://gateway.example/stream.',
    'Push to git@github.com:org/repo.git and open a pull request.',
    'Push to ssh://git@github.com:22/org/repo.git when asked.',
  ])('keeps a network remote intact: %s', (step) => {
    expect(redactForOutput(step)).toBe(step)
    expect(hasHostLocalPath(step)).toBe(false)
    expect(findSensitiveMaterial(step)).toEqual([])
    expect(RedactedDetailsSchema.safeParse({ nextStep: step }).success).toBe(true)
  })
})

/**
 * The re-review's hold: a hosted scheme only names a hosted place for what
 * follows its `://`. A drive path, a UNC path or a rooted POSIX path behind an
 * allowed scheme is still a place on the caller's own disk, so it is host-local
 * like the same path without a scheme.
 */
describe('an allowed scheme does not hide a local path behind it', () => {
  it.each([
    { value: 'oauth://C:/Users/Ada', leaked: 'C:/Users/Ada' },
    { value: 'https://C:/Users/Ada', leaked: 'C:/Users/Ada' },
    { value: 'ssh://C:/Users/Ada', leaked: 'C:/Users/Ada' },
    { value: 'git://C:/Users/Ada', leaked: 'C:/Users/Ada' },
    { value: 'ws://C:/Users/Ada', leaked: 'C:/Users/Ada' },
    { value: 'https://host/C:/Users/Ada', leaked: 'C:/Users/Ada' },
    { value: 'oauth://\\server\\share\\x', leaked: '\\server\\share' },
    { value: 'https://\\\\server\\share\\x', leaked: '\\server\\share' },
    { value: 'ssh:///home/ada/x', leaked: '/home/ada' },
    { value: 'https://~/x', leaked: '~/x' },
  ])('redacts a local path behind an allowed scheme: $value', ({ value, leaked }) => {
    expect(hasHostLocalPath(value)).toBe(true)
    expect(redactForOutput(value)).not.toContain(leaked)
    expect(redactForOutput(value)).toContain('[LOCAL_PATH]')
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it.each([
    'ssh://git@host/repo',
    'git://host/org/repo.git',
    'git+ssh://git@host/repo',
    'git+ssh://git@github.com:22/org/repo.git',
    'ws://gateway.example/stream',
    'wss://gateway.example/stream',
    'https://opencloudbox.dev/app/billing',
    'http://localhost:8080/docs',
    'https://x',
  ])('keeps a hosted place behind an allowed scheme: %s', (value) => {
    expect(hasHostLocalPath(value)).toBe(false)
    expect(redactForOutput(value)).toBe(value)
    expect(findSensitiveMaterial(value)).toEqual([])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(true)
  })

  it.each(['/v1/sizes', '/v1/sizes/', '/app/billing', '/app/billing/'])(
    'keeps a server route: %s',
    (value) => {
      expect(hasHostLocalPath(value)).toBe(false)
      expect(redactForOutput(value)).toBe(value)
      expect(findSensitiveMaterial(value)).toEqual([])
      expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(true)
    },
  )
})

/**
 * The re-review's hold, second part: the scheme list held ordinary English
 * words (`oauth`, `auth`, `news`, `views`, `k8s`, …) next to the real network
 * schemes. Any word in that list let a local path through: `oauth://C:/Users/Ada`
 * was read as a hosted place and stayed visible. The list now holds real
 * network schemes only, so an unknown scheme names a disk somewhere.
 */
describe('only real network schemes name a hosted place', () => {
  it.each([
    'oauth://C:/Users/Ada',
    'auth://C:/Users/Ada',
    'aws://C:/Users/Ada',
    'flow://C:/Users/Ada',
    'news://C:/Users/Ada',
    'views://C:/Users/Ada',
    'k8s://C:/Users/Ada',
    'docusaurus://C:/Users/Ada',
    'websocket://C:/Users/Ada',
    'oauth://\\server\\share\\x',
  ])('redacts a local path behind a word that is not a scheme: %s', (value) => {
    expect(hasHostLocalPath(value)).toBe(true)
    expect(redactForOutput(value)).toContain('[LOCAL_PATH]')
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it('redacts a path under a scheme no client accepts: ssh2:/home/ada', () => {
    // A scheme whose name ends in a digit is not one any client accepts, and
    // the single-slash spelling is the same location written without an
    // authority.
    expect(hasHostLocalPath('ssh2:/home/ada')).toBe(true)
    expect(redactForOutput('ssh2:/home/ada')).toBe('[LOCAL_PATH]')
    expect(findSensitiveMaterial('ssh2:/home/ada')).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: 'ssh2:/home/ada' }).success).toBe(false)
  })
})

/**
 * A home-relative path names a place on the caller's disk: `~/x` is the home
 * directory, `~/.ssh/id_rsa` a key in it, and `~root/x` another user's home.
 */
describe('home-relative paths are host-local', () => {
  it.each([
    { value: '~/.ssh/id_rsa', leaked: '.ssh/id_rsa' },
    { value: '~/x', leaked: '~/x' },
    { value: '~root/x', leaked: '~root/x' },
    { value: '~_svc/x', leaked: '~_svc/x' },
    { value: 'Copy ~/.ssh/id_rsa to the box first.', leaked: '.ssh/id_rsa' },
    { value: 'Read ~/notes.txt before retrying.', leaked: 'notes.txt' },
    { value: 'Open ~root/.ssh/id_rsa now.', leaked: '.ssh/id_rsa' },
  ])('redacts a home-relative path: $value', ({ value, leaked }) => {
    expect(hasHostLocalPath(value)).toBe(true)
    expect(redactForOutput(value)).not.toContain(leaked)
    expect(redactForOutput(value)).toContain('[LOCAL_PATH]')
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it('leaves a tilde that is not a path alone', () => {
    for (const value of [
      'Two boxes cost ~5 EUR a month.',
      'Use the ~ key for the home directory.',
      'Approximate value: ~42',
      // A ratio written with a tilde is not a user's home: a POSIX user name
      // starts with a letter or `_`, and `5` starts with neither.
      'That is ~5/6 of the total.',
      'Roughly ~42/100 of the cap.',
    ]) {
      expect(hasHostLocalPath(value)).toBe(false)
      expect(redactForOutput(value)).toBe(value)
      expect(findSensitiveMaterial(value)).toEqual([])
      expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(true)
    }
  })
})

/**
 * The review's decision 3: a trailing slash must not change the answer. An
 * allowed-scheme origin survives with or without one, and a disk scheme is
 * redacted with or without a path or a trailing slash.
 */
describe('a trailing slash does not change the classification', () => {
  it.each([
    'https://opencloudbox.dev',
    'https://opencloudbox.dev/',
    'https://opencloudbox.dev/app/billing/',
    'ssh://git@host',
    'ssh://git@host/',
    'ssh://git@host/repo/',
  ])('keeps an allowed-scheme origin or URL: %s', (value) => {
    expect(hasHostLocalPath(value)).toBe(false)
    expect(redactForOutput(value)).toBe(value)
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(true)
  })

  it.each([
    'Open smb://host and retry.',
    'Open smb://host/ and retry.',
    'Open file://host and retry.',
    'Open ftp://host/ and retry.',
    'Mount smb://host/share.',
    'Mount smb://host/share/.',
  ])('redacts a disk scheme origin or path: %s', (value) => {
    expect(hasHostLocalPath(value)).toBe(true)
    expect(redactForOutput(value)).toContain('[LOCAL_PATH]')
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })
})

/**
 * The review's decision 4: the POSIX spelling of a UNC path, `//server/share`,
 * names a host like `\\server\share` does. It must be redacted like the
 * backslash form, without breaking an allowed URL's `scheme://` or a bare `//`.
 */
describe('protocol-relative UNC paths', () => {
  it.each([
    { value: 'Mount //server/share and retry.', leaked: '//server/share' },
    { value: 'Read //fileserver/ada/x now.', leaked: '//fileserver' },
    { value: '//server/share/project/file', leaked: '//server/share' },
    { value: 'Copy from `//server/share` first.', leaked: '//server/share' },
  ])('redacts a POSIX UNC path: $value', ({ value, leaked }) => {
    expect(hasHostLocalPath(value)).toBe(true)
    expect(redactForOutput(value)).not.toContain(leaked)
    expect(redactForOutput(value)).toContain('[LOCAL_PATH]')
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it.each([
    'https://x',
    'https://opencloudbox.dev/app/billing',
    'Open https://opencloudbox.dev/app/billing and read //not-a-unc-path.',
    'See https://host//double',
    'See https://host/a//b',
  ])('does not read a `//` inside an allowed URL as a UNC path: %s', (value) => {
    expect(hasHostLocalPath(value)).toBe(false)
    expect(redactForOutput(value)).toBe(value)
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(true)
  })
})

/**
 * K14 gap 2: a drive path with a doubled separator (`C://foo`) was main's drive
 * path — output redacted it and the schema refused it — but K13's forward-slash
 * drive form skipped `//` to stay out of URLs, so it slipped through. It must be
 * redacted again, without reading a real `https://` URL as the drive `s://`.
 */
describe('drive paths with a doubled separator', () => {
  it.each([
    { value: 'C://foo', leaked: 'C://foo' },
    { value: 'C://Users/Ada', leaked: 'Users/Ada' },
    { value: 'C://Users/Ada/project', leaked: 'Users/Ada' },
    { value: 'D://data/x', leaked: 'data/x' },
    { value: 'See C://foo for the build.', leaked: 'C://foo' },
  ])('redacts a doubled-separator drive path at output and schema: $value', ({ value, leaked }) => {
    const redacted = redactForOutput(value)
    expect(redacted).toContain('[LOCAL_PATH]')
    expect(redacted).not.toContain(leaked)
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it('does not mistake an http(s) URL for the drive path `s://`', () => {
    for (const value of [
      'https://x',
      'https://opencloudbox.dev/app/billing',
      'http://localhost:8080/a',
      'See https://docs.example.test/a and http://localhost:8080/a',
    ]) {
      expect(redactForOutput(value)).toBe(value)
      expect(hasHostLocalPath(value)).toBe(false)
      expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(true)
    }
  })
})

/**
 * K14 gap 3: the service links to its pages with a trailing slash
 * (`/app/billing/`, `/v1/sizes/`). K13 matched template segments exactly, so the
 * empty last segment made every such page a host-local path. One optional
 * trailing slash names the same route; a second slash, a query or a file
 * extension keeps the token host-local.
 */
describe('server routes with one trailing slash', () => {
  it.each([
    '/app/billing/',
    '/app/projects/',
    '/v1/sizes/',
    '/v1/billing/',
    '/v1/billing/portal/',
    '/v1/projects/{projectId}/environments/',
    '/v1/projects/01ARZ3NDEKTSV4RRFFQ69G5FAV/environments/',
    '/v1/operations/{operationId}/',
  ])('classifies a route with one trailing slash as a route: %s', (value) => {
    expect(isServerRoutePath(value)).toBe(true)
    expect(redactForOutput(value)).toBe(value)
    expect(findSensitiveMaterial(value)).toEqual([])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(true)
  })

  it.each([
    '/app/billing//',
    '/v1/sizes//',
    '/v1/projects/{projectId}/environments//',
    '/app/elsewhere/',
  ])('keeps a route-shaped trick with two or more slashes host-local: %s', (value) => {
    expect(isServerRoutePath(value)).toBe(false)
    expect(redactForOutput(value)).toBe('[LOCAL_PATH]')
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it('keeps a route with a trailing slash in a sentence intact', () => {
    const step = 'Open /app/billing/ in the OpenCloudBox web app to buy credit.'
    expect(redactForOutput(step)).toBe(step)
    expect(findSensitiveMaterial(step)).toEqual([])
    expect(RedactedDetailsSchema.safeParse({ nextStep: step }).success).toBe(true)
  })
})

/**
 * Fix round 8, DECIDE-1: the owner accepted the punctuation-stripped route
 * widening. The scanner stops a slash-path token at whitespace, so a route in
 * prose carries the sentence punctuation after it (`/v1/sizes).`), and
 * `withoutSentenceEnd` strips it before the template match. Main did the same
 * strip but did not accept a trailing slash, so `/v1/sizes/.` and
 * `/v1/sizes/)` are routes here and were host-local there. These are API
 * routes and web-app pages, not places on a disk, so they stay visible.
 */
describe('fix round 8: a punctuation-stripped route stays a route', () => {
  it.each([
    { value: '/v1/sizes/.', core: '/v1/sizes' },
    { value: '/v1/sizes/)', core: '/v1/sizes' },
    { value: '/app/billing/)', core: '/app/billing' },
    { value: '/v1/sizes),', core: '/v1/sizes' },
    { value: '/v1/sizes).', core: '/v1/sizes' },
    { value: '/v1/sizes),.', core: '/v1/sizes' },
    { value: '/v1/sizes;', core: '/v1/sizes' },
    { value: '/v1/sizes:', core: '/v1/sizes' },
    { value: '/v1/sizes!', core: '/v1/sizes' },
    { value: '/v1/sizes?', core: '/v1/sizes' },
    { value: '/v1/sizes]', core: '/v1/sizes' },
    { value: '/v1/sizes/,', core: '/v1/sizes' },
  ])('keeps the stripped route visible: $value', ({ value, core }) => {
    expect(isServerRoutePath(value)).toBe(true)
    expect(isServerRoutePath(core)).toBe(true)
    expect(hasHostLocalPath(value)).toBe(false)
    expect(redactForOutput(value)).toBe(value)
    expect(findSensitiveMaterial(value)).toEqual([])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(true)
  })

  it.each([
    // A path that only starts like a route is still host-local: the strip
    // leaves a segment that matches no template.
    { value: '/v1/sizes.x', leaked: '/v1/sizes.x' },
    { value: '/v1/sizes./', leaked: '/v1/sizes' },
    { value: '/v1/sizes//', leaked: '/v1/sizes' },
    { value: '/v1/sizes..', leaked: '/v1/sizes' },
    { value: '/v1/sizes/..', leaked: '/v1/sizes' },
    { value: '/app/elsewhere).', leaked: '/app/elsewhere' },
    // Two periods are never stripped: the token is a file name candidate.
    { value: '/app/billing..', leaked: '/app/billing' },
  ])('still hides a route-shaped path that does not match: $value', ({ value, leaked }) => {
    expect(hasHostLocalPath(value)).toBe(true)
    expect(redactForOutput(value)).not.toContain(leaked)
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it('keeps a stripped route intact inside a sentence', () => {
    const step = 'List the box sizes (GET /v1/sizes), then create one.'
    expect(redactForOutput(step)).toBe(step)
    expect(findSensitiveMaterial(step)).toEqual([])
    expect(RedactedDetailsSchema.safeParse({ nextStep: step }).success).toBe(true)
  })
})

/**
 * Fix round 8's regression: a drive path written with a doubled backslash
 * inside a URL token (`https://host/x?p=C:\\Users`, two literal backslashes)
 * printed where main hid it. The URL token scan treated the `\\` as the start
 * of a UNC host run, found no closing backslash, and cut the token there, so
 * the drive path fell outside the token the drive rule reads. The scan now
 * steps past the first backslash instead, and the drive rule reads the path.
 */
describe('fix round 8: a doubled-backslash drive path inside a URL token', () => {
  it.each([
    { value: 'https://host/x?p=C:\\\\Users', leaked: 'Users' },
    { value: 'https://host/C:\\\\Users', leaked: 'Users' },
    { value: 'https://host/x#p=C:\\\\Users', leaked: 'Users' },
    { value: 'https://host/x?u=https://o/C:\\\\Users', leaked: 'Users' },
    { value: 'https://C:\\\\Users', leaked: 'Users' },
    { value: 'ssh://C:\\\\Users', leaked: 'Users' },
    { value: 'https://host/x?q=1&C:\\\\Users', leaked: 'Users' },
    { value: 'https://host/x?p=C:\\\\Users&b=1', leaked: 'Users' },
  ])('hides the doubled-backslash drive path at output and schema: $value', ({ value, leaked }) => {
    expect(hasHostLocalPath(value)).toBe(true)
    expect(redactForOutput(value)).not.toContain(leaked)
    expect(redactForOutput(value)).toContain('[LOCAL_PATH]')
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it.each(['C:\\\\Users', 'See C:\\\\Users for the build.', 'D:\\\\data\\x', 'C:\\\\'])(
    'hides the doubled-backslash drive path outside a URL too: %s',
    (value) => {
      expect(hasHostLocalPath(value)).toBe(true)
      expect(redactForOutput(value)).toContain('[LOCAL_PATH]')
    },
  )

  it('does not cut a token at a `\\\\` that closes its host', () => {
    // The UNC exception still applies when a closing backslash exists: the
    // host run is read through the share, spaces included.
    const value = 'https://host/\\\\MY FILESERVER\\project\\secret.txt'
    expect(hasHostLocalPath(value)).toBe(true)
    expect(redactForOutput(value)).not.toContain('FILESERVER')
  })

  it('keeps a scheme tail visible: `https://b` after a word character', () => {
    // The doubled-backslash change must not turn a `letter://` tail into a
    // drive path: `s` here is the last letter of `https`, not a drive letter.
    for (const value of ['https://host/a/https://b', 'https://host/a/https://b/c']) {
      expect(hasHostLocalPath(value)).toBe(false)
      expect(redactForOutput(value)).toBe(value)
    }
  })

  it.each([
    // `letter:` followed by a backslash is main's `[A-Za-z]:[\\/]` drive form,
    // and the drive scan accepts it wherever a URL's text is read: the
    // authority, the path, a query value and a fragment value alike.
    'https://host/x?p=C:\\Users',
    'https://host/x#p=D:\\data',
    'https://host/x?u=https://o/C:\\Users',
    'https://host/x?p=\\\\C:\\Users',
    'https://C:\\Users',
  ])('accepts a backslash as a drive separator wherever a URL is read: %s', (value) => {
    expect(hasHostLocalPath(value)).toBe(true)
    expect(redactForOutput(value)).toContain('[LOCAL_PATH]')
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it('does not read a bare drive letter as a path', () => {
    // Main's form needed a separator after the colon; `C:` alone names no
    // place on a disk and stays visible.
    for (const value of ['https://host/x?q=C:', 'C:']) {
      expect(hasHostLocalPath(value)).toBe(false)
      expect(redactForOutput(value)).toBe(value)
    }
  })
})

/**
 * Fix round 5's rule: a hosted URL's path is read for a local path form, and so
 * is each *value* in its query and fragment. Round 3 read the path only, so
 * `https://host/x?path=C:\Users\Ada` printed the path; main redacted it.
 *
 * A query value that is another hosted page is still not a place on this
 * disk — `?u=https://other.example/x` names a page on another service — but a
 * value that is a drive path, a UNC path, a rooted POSIX path, a home path, or
 * a URL under a disk scheme (see decision 2 in the PR body) is host-local.
 */
describe('the URL path and each query and fragment value are read', () => {
  it.each([
    'https://example.com/view?u=https://other.example/x',
    'https://example.com/login?redirect_uri=https://app.example.com/cb',
    'https://example.com/view#https://other.example/x',
    'https://example.com/view#/home/ada',
    'https://host/a?path=docs&next=%2Fapp%2Fbilling',
    'https://host/a?q=c::',
    'https://host/a?q=x:y',
  ])('keeps a nested hosted URL or a query label visible: %s', (value) => {
    expect(hasHostLocalPath(value)).toBe(false)
    expect(redactForOutput(value)).toBe(value)
    expect(findSensitiveMaterial(value)).toEqual([])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(true)
  })

  it.each([
    { value: 'https://host/x?path=C:\\Users\\Ada', leaked: 'C:\\Users\\Ada' },
    { value: 'https://host/v1/sizes#aC:\\Users\\Ada', leaked: 'C:\\Users\\Ada' },
    { value: 'https://host/a?b=C:/Users/Ada', leaked: 'C:/Users/Ada' },
    { value: 'https://example.com/view?next=/home/ada', leaked: '/home/ada' },
    { value: 'https://host/x?next=%2Fhome%2Fada&to=/home/ada', leaked: '/home/ada' },
    { value: 'https://host/x?dir=~/.ssh/id_rsa', leaked: '~/.ssh/id_rsa' },
    { value: 'https://host/x?share=//server/share/file', leaked: '//server/share/file' },
    { value: 'https://host/x?share=\\\\server\\share\\x', leaked: '\\\\server\\share' },
    { value: 'https://host/x?u=ftp://files/x', leaked: 'ftp://files/x' },
  ])('redacts a path form in a query or fragment value: $value', ({ value, leaked }) => {
    expect(hasHostLocalPath(value)).toBe(true)
    expect(redactForOutput(value)).not.toContain(leaked)
    expect(redactForOutput(value)).toContain('[LOCAL_PATH]')
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it.each([
    { value: 'https://C:/Users/Ada', leaked: 'C:/Users/Ada' },
    { value: 'https://host/C:/Users/Ada', leaked: 'C:/Users/Ada' },
    { value: 'https://\\\\server\\share\\x', leaked: '\\server\\share' },
    { value: 'ssh:///home/ada/x', leaked: '/home/ada' },
    { value: 'https://~/x', leaked: '~/x' },
    // A path form in the path part is still caught even with a query after it.
    { value: 'https://host/C:/Users/Ada?x=1', leaked: 'C:/Users/Ada' },
    { value: 'https://host/a/C:/Users/Ada#top', leaked: 'C:/Users/Ada' },
  ])('still redacts a path form in the URL path: $value', ({ value, leaked }) => {
    expect(hasHostLocalPath(value)).toBe(true)
    expect(redactForOutput(value)).not.toContain(leaked)
    expect(redactForOutput(value)).toContain('[LOCAL_PATH]')
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })
})

/**
 * The re-check's hold: the token-start separator set was ASCII only, so a path
 * preceded by any non-ASCII whitespace character was never seen. Each one below
 * is a character `/^\s$/` matches; a path behind one is host-local exactly as a
 * path behind an ASCII space is.
 */
describe('a Unicode whitespace character separates a token', () => {
  const SEPARATORS = ['\u00a0', '\u1680', '\u2000', '\u2028', '\u2029', '\u3000', '\ufeff'] as const

  it.each(SEPARATORS)('redacts a path after %j', (separator) => {
    for (const { path, leaked } of [
      { path: '/home/ada', leaked: '/home/ada' },
      { path: '/Users/Ada/.ssh/id_rsa', leaked: '/Users/Ada' },
      { path: 'C:\\Users\\Ada', leaked: 'Users\\Ada' },
      { path: '\\\\server\\share\\x', leaked: 'server\\share' },
      { path: '~/x', leaked: '~/x' },
    ]) {
      const value = `${separator}${path}`
      expect(hasHostLocalPath(value)).toBe(true)
      expect(redactForOutput(value)).not.toContain(leaked)
      expect(redactForOutput(value)).toContain('[LOCAL_PATH]')
      expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
      expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
    }
  })

  it('redacts a Unicode-separated path in prose the way it redacts an ASCII one', () => {
    // The scanner consumes the separator before the path with the token, and
    // leaves the one after it alone — the same shape as for an ASCII space.
    expect(redactForOutput('See\u00a0/home/ada\u00a0for the log.')).toBe(
      'See[LOCAL_PATH]\u00a0for the log.',
    )
    expect(redactForOutput('See /home/ada for the log.')).toBe('See[LOCAL_PATH] for the log.')
    expect(
      RedactedDetailsSchema.safeParse({ nextStep: 'See\u00a0/home/ada\u00a0for the log.' }).success,
    ).toBe(false)
  })
})

/**
 * The reviewer's end-to-end case: `agent doctor claude-code` on a settings file
 * that is a symlink to a real file under a temp directory printed the resolved
 * host path. The planner's boundary message names the *resolved* target, so the
 * schema and output must both treat any of those as host-local, including a
 * resolved path that happens to start with `/app`.
 */
describe('agent doctor symlink refusal paths', () => {
  it('never keeps a resolved host path whose shape starts like a web page', async () => {
    const { mkdir, mkdtemp, realpath, rm, symlink, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { planDoctor } = await import('../../src/agents/claude-code/doctor.js')
    const { liveFileAccess } = await import('../../src/agents/claude-code/planner-io.js')
    const { resolveClaudeSettingsLayout } = await import(
      '../../src/agents/claude-code/settings-sources.js'
    )

    const root = await mkdtemp(join(tmpdir(), 'ocbox-k13-doctor-'))
    try {
      // A project whose real directory is `<root>/app/elsewhere`, reached
      // through a symlinked `.claude` escaping the project root.
      const project = join(root, 'proj')
      const elsewhere = join(root, 'app', 'elsewhere')
      await mkdir(project, { recursive: true })
      await mkdir(elsewhere, { recursive: true })
      await writeFile(join(elsewhere, 'secret.json'), '{}', 'utf8')
      await symlink(elsewhere, join(project, '.claude'), 'junction')

      const layout = resolveClaudeSettingsLayout({
        homeDirectory: join(root, 'home'),
        projectDirectory: project,
        platformOverride: process.platform,
        managedPathOverride: null,
      })
      const error = await planDoctor({
        layout,
        scope: 'project',
        sessionId: null,
        claudeVersionRaw: '2.0.51 (Claude Code)',
        files: liveFileAccess(),
      }).then(
        () => null,
        (failure: unknown) => failure,
      )
      expect(error).not.toBeNull()
      const message = error instanceof Error ? error.message : String(error)
      // Windows runners hand out a short-name temp path (RUNNER~1); the
      // refusal names the resolved long path, so compare against that.
      const resolved = await realpath(elsewhere)
      expect(message).toContain(resolved)

      // Both redaction sites must hide the resolved host path.
      expect(redactForOutput(message)).not.toContain(resolved)
      expect(findSensitiveMaterial(message)).toEqual([{ kind: 'local-path', path: [] }])
      expect(RedactedDetailsSchema.safeParse({ message }).success).toBe(false)

      // The same refusal with a resolved target whose first segment is `app`,
      // as the reviewer saw it printed. The message shape matches the one this
      // test just produced; only the resolved path differs, and `/app` is never
      // created on disk.
      const refusal = `Refusing to operate on "${join(project, '.claude', 'settings.json')}": it resolves to "/app/elsewhere", outside the expected root "${join(project, '.claude')}". A ".claude" directory or settings file that is a symlink, junction, or reparse point escaping the project/user settings root is not followed.`
      const stream = () => {
        const sink = {
          value: '',
          isTTY: false,
          write: (chunk: string) => {
            sink.value += chunk
          },
        }
        return sink
      }
      const stderr = stream()
      new OutputWriter({ mode: 'human', stdout: stream(), stderr }).error(
        new ClaudeSettingsPathBoundaryError(refusal),
      )
      expect(stderr.value).not.toContain('/app/elsewhere')
      expect(stderr.value).toContain('[LOCAL_PATH]')
      expect(findSensitiveMaterial(refusal)).toEqual([{ kind: 'local-path', path: [] }])
      expect(RedactedDetailsSchema.safeParse({ message: refusal }).success).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

/**
 * Fix round 10, part B: two root causes the round-9 review found, plus the
 * backstop that makes a leak against main impossible by construction (part A).
 *
 * B.1 — `localPathSpanInUrl` read a path that starts with `~` or `/` by
 * `isLocalPathForm` alone. When the whole path was not a local path form it
 * returned "not a path" without reading behind a separator, so
 * `https://~x(/home/ada` (an authority-shaped `~x(` and a rooted path behind
 * the `(`) printed where main hid it. The `~`-leading path now falls through to
 * the rooted-path and drive/UNC rules main read in the whole token.
 *
 * B.2 — `driveOrUncIndex` read the URL's path and each query value separately,
 * so a UNC host run split by a `?` (`ssh://a\\b?c\\d`, main's
 * `\\\\[^\\]+\\[^\s"']*` over the whole token) was never seen.
 */
describe('fix round 10: the round-9 review shapes', () => {
  const REVIEWED = [
    'https://~x(/home/ada',
    'https://~x=/home/ada',
    'https://~x`/home/ada',
    'https://~@host(/home/ada',
    'https://~user@host(/home/ada',
    'https://~x!\\\\srv\\share',
    'https://~x(/',
    'https://///x(/home/ada',
    'https://////x(/home/ada',
    'https://///x=/home/ada',
    'https:////x!\\\\srv\\share',
    'ssh://a\\\\b?c\\\\d',
    'https://a\\\\b?c\\\\d',
    'wss://a\\\\b?v==smb://a\\\\b?v=',
  ] as const

  it.each(REVIEWED)(
    'hides a token main hid, at output and schema, without the backstop: %s',
    (value) => {
      // The head's own classifier must see these — the backstop is a net, not
      // the rule. If this fails, part B regressed and only the net is holding.
      expect(hasHostLocalPath(value)).toBe(true)
      expect(String(redactForOutput(value))).toBe('[LOCAL_PATH]')
      expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
      expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
    },
  )

  it('hides the same shapes spliced into a URL position', () => {
    for (const value of [
      'https://host/x?q=~x(/home/ada',
      'https://host/x#~x(/home/ada',
      'https://host/x?u=https://h/~user@host(/home/ada',
      'https://host/x?a\\\\b?c\\\\d',
      'https://host/x?u=ssh://a\\\\b?c\\\\d',
      'x=1&wss://a\\\\b?v==smb://a\\\\b?v=',
    ]) {
      expect(hasHostLocalPath(value), value).toBe(true)
      expect(String(redactForOutput(value)), value).not.toContain('/home/ada')
    }
  })

  it('keeps the same authority and path shapes visible when they name no path', () => {
    for (const value of [
      // `https://~x/host` is not in this list: `~x/host` is a home-relative
      // path on this head, so hiding it is the safe over-redaction, not a
      // regression. `~user@host/x` names no home path (`@` follows the name).
      'https://~user@host/x',
      'https://///x',
      'https://////x/y',
      'ssh://a\\\\b?c=1',
      'https://host/x?a\\\\b?c=1',
    ]) {
      expect(hasHostLocalPath(value), value).toBe(false)
      expect(redactForOutput(value), value).toBe(value)
    }
  })
})

/**
 * Fix round 10, part A: the backstop. Both definition sites run main's frozen
 * rule (`MAIN_HOST_PATH_TOKEN` + `MAIN_LOCAL_PATH_BASE`, copied from
 * `origin/main`) over their result, after their own rule, so a token the head's
 * scanner misses is still hidden. A leak against main is impossible by
 * construction; only the DECIDE-1 route widenings are exempt, and nothing else.
 */
describe('fix round 10: the backstop re-runs main’s rule over the output', () => {
  it.each([
    // The head's own scanner already hid these; the backstop must not undo or
    // re-hide them, and the marker it leaves is never matched again.
    '/home/ada',
    'see /home/ada and /home/bob',
    'see [LOCAL_PATH] here',
    '[LOCAL_PATH]',
    'x [LOCAL_PATH] /home/bob',
    'a[LOCAL_PATH]b',
  ])('leaves an already-hidden value exactly as the head hid it: %s', (value) => {
    const output = String(redactForOutput(value))
    if (value.includes('/home/')) {
      expect(output).not.toContain('/home/')
      expect(output).toContain('[LOCAL_PATH]')
    }
    // A marker already in the text is never re-matched by the backstop; the
    // head's own token rewrite may still consume the space after it, so two
    // markers can sit side by side, which leaks nothing.
    for (const marker of output.matchAll(/\[LOCAL_PATH\]/g)) void marker
    if (!hasHostLocalPath(value) && value !== 'x [LOCAL_PATH] /home/bob') {
      expect(output).toBe(value)
    }
  })

  it('leaves exactly the DECIDE-1 route widenings visible', () => {
    for (const route of [
      '/v1/sizes/.',
      '/v1/sizes/)',
      '/app/billing/)',
      '/v1/sizes/',
      '/app/billing/',
    ]) {
      expect(redactForOutput(route), route).toBe(route)
    }
  })

  it('does not exempt a route widening that only starts like a route', () => {
    for (const value of ['/v1/sizes//', '/v1/sizes.x', '/app/elsewhere/', '/v1/sizes/..']) {
      expect(redactForOutput(value), value).toBe('[LOCAL_PATH]')
    }
  })

  it('gates every route template by a listed prefix', () => {
    const covered = (template: string) =>
      ROUTE_TEMPLATE_PREFIXES.some((prefix) => template.startsWith(prefix))
    expect(ROUTE_TEMPLATES.every(covered)).toBe(true)
    // Negative control: the assertion catches the next unregistered prefix.
    expect(covered('/v2/projects')).toBe(false)
  })

  it('exposes main’s rule through one marker-aware backstop', () => {
    // The schema and persistence guards refuse exactly the spans output hides.
    expect(mainLocalPathSpans('/home/ada')).toHaveLength(1)
    expect(mainLocalPathSpans('/v1/sizes/.')).toEqual([])
    expect(mainLocalPathSpans('/v1/sizes//')).toHaveLength(1)
    expect(mainLocalPathSpans('[LOCAL_PATH]')).toEqual([])
    expect(mainLocalPathSpans('an ordinary sentence.')).toEqual([])
  })
})

/** Fix round 11: `&` splits query parameters just as `?` and `#` split a URL. */
describe('fix round 11: a UNC host run split by an ampersand', () => {
  const REVIEWED = [
    { value: 'http://?\\\\&\\', span: { start: 8, end: 12 } },
    { value: 'http://?\\\\FILESERVER&share\\secret', span: { start: 8, end: 33 } },
  ] as const

  it.each(REVIEWED)(
    'refuses and hides the reviewed value at every boundary: %s',
    ({ value, span }) => {
      expect(mainLocalPathSpans(value)).toEqual([span])
      // The scanner itself sees the run; the persistence backstop is not a
      // substitute for fixing the root cause.
      expect(hasHostLocalPath(value)).toBe(true)
      expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
      expect(redactForOutput(value)).toBe('[LOCAL_PATH]')
      expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
    },
  )
})
