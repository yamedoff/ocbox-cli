import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { mapApiFailureToOcboxError } from '../../src/api/client/errors.js'
import { RedactedDetailsSchema } from '../../src/errors/index.js'
import { findSensitiveMaterial, REDACTED_VALUE, redactForOutput } from '../../src/security/index.js'
import {
  hasHostLocalPath,
  hideMainLocalPaths,
  isHostLocalToken,
  isServerRoutePath,
} from '../../src/security/route-path.js'

const REQUEST_ID = '11111111-1111-4111-8111-111111111111'

/**
 * The four classifiers must agree on every input: `redactForOutput` and
 * `findSensitiveMaterial` report a local path exactly when `hasHostLocalPath`
 * does, and `RedactedDetailsSchema` refuses the same strings. The corpus below
 * holds the ten hosted next steps, the host-local shapes main caught, and every
 * K14 gap case; the property test after it widens the same agreement to a few
 * thousand random strings built from the characters the rules care about.
 */
describe('the four classifiers agree on a shared corpus', () => {
  type Case = { readonly value: string; readonly hostLocal: boolean }

  const SERVER_NEXT_STEPS = [
    'List the box sizes your plan offers (GET /v1/sizes), then create the box with one of them.',
    'Open the billing portal (POST /v1/billing/portal) to change or cancel it.',
    'Start a checkout (POST /v1/billing/checkout); the portal opens after the first payment.',
    'List the project environments (GET /v1/projects/{projectId}/environments) and create one (POST) when needed.',
    "Get the account's billing: plan, how it is paid (none, credit or exempt), credit in micro-USD, box-hours used this month and the plan's cap, and boxes at once. The same body as GET /v1/billing. Next: with plan none or no credit left, buy credit or start Starter in the web app's billing page.",
    'Open /app/billing in the OpenCloudBox web app to buy credit or subscribe.',
  ] as const

  const HOST_LOCAL_PATHS = [
    '/home/x',
    'See /Users/x for the project.',
    'The file is at /tmp/x.',
    '/var/folders/ab/cd/T/x',
    'Read /workspace/.env before retrying.',
    'C:\\Users\\x\\project',
    '\\\\host\\share\\file',
    '\\\\MY FILESERVER\\project\\secret.txt',
    '\\\\server\\',
    'C:\\',
    'aC:\\Users\\Ada\\file.txt',
    '/',
    '`/home/ada/x`',
    '/app/elsewhere',
    '/app/home/ada/.ssh/id_rsa',
    '/v1/home/alice/x',
  ] as const

  const CORPUS: readonly Case[] = [
    ...SERVER_NEXT_STEPS.map((value) => ({ value, hostLocal: false })),
    ...HOST_LOCAL_PATHS.map((value) => ({ value, hostLocal: true })),
    // Gap 1: disk schemes and the https links that stay.
    { value: 'Open file:///home/ada/.ssh/id_rsa to continue.', hostLocal: true },
    { value: 'Read file://localhost/etc/passwd first.', hostLocal: true },
    { value: 'Read file:///C:/Users/Ada/x first.', hostLocal: true },
    { value: 'Read file:/home/ada first.', hostLocal: true },
    { value: 'Fetch ftp://files.example.com/pub/ada and retry.', hostLocal: true },
    { value: 'Copy from smb://host/share/ada, then retry.', hostLocal: true },
    { value: 'Open https://opencloudbox.dev/app/billing to buy credit.', hostLocal: false },
    { value: 'See http://localhost:8080/docs for the local mock.', hostLocal: false },
    { value: 'https://x', hostLocal: false },
    // Decision 2: network schemes name hosted places.
    { value: 'Add the remote ssh://git@host/repo and push.', hostLocal: false },
    { value: 'Clone it from git://host/org/repo.git first.', hostLocal: false },
    { value: 'The box forwards ws://gateway.example/stream.', hostLocal: false },
    { value: 'The box forwards wss://gateway.example/stream.', hostLocal: false },
    { value: 'Push to git@github.com:org/repo.git and open a pull request.', hostLocal: false },
    // Decision 3: a trailing slash changes nothing.
    { value: 'https://opencloudbox.dev', hostLocal: false },
    { value: 'https://opencloudbox.dev/', hostLocal: false },
    { value: 'Open smb://host and retry.', hostLocal: true },
    { value: 'Open smb://host/ and retry.', hostLocal: true },
    // Decision 4: POSIX UNC spelling.
    { value: 'Mount //server/share and retry.', hostLocal: true },
    { value: '//server/share/project/file', hostLocal: true },
    { value: 'See https://host//double', hostLocal: false },
    { value: 'See https://host/a//b', hostLocal: false },
    // Gap 2: doubled-separator drive paths and real URLs.
    { value: 'C://foo', hostLocal: true },
    { value: 'C://Users/Ada', hostLocal: true },
    { value: 'D://data/x', hostLocal: true },
    { value: 'See C://foo for the build.', hostLocal: true },
    { value: 'https://docs.example.test/a', hostLocal: false },
    // Gap 3: one trailing slash stays a route, two stay a path.
    { value: '/app/billing/', hostLocal: false },
    { value: '/v1/sizes/', hostLocal: false },
    { value: '/v1/projects/{projectId}/environments/', hostLocal: false },
    { value: 'Open /app/billing/ in the web app.', hostLocal: false },
    { value: '/app/billing//', hostLocal: true },
    { value: '/v1/sizes//', hostLocal: true },
    // Route-shaped tricks that stay host-local.
    { value: '/app/elsewhere/', hostLocal: true },
    { value: '/v1/home/alice/x', hostLocal: true },
    { value: '/', hostLocal: true },
    // The re-review's hold: an allowed scheme only names a hosted place for
    // what follows its `://`.
    { value: 'oauth://C:/Users/Ada', hostLocal: true },
    { value: 'https://C:/Users/Ada', hostLocal: true },
    { value: 'ssh://C:/Users/Ada', hostLocal: true },
    { value: 'git://C:/Users/Ada', hostLocal: true },
    { value: 'ws://C:/Users/Ada', hostLocal: true },
    { value: 'https://host/C:/Users/Ada', hostLocal: true },
    { value: 'oauth://\\server\\share\\x', hostLocal: true },
    { value: 'https://\\\\server\\share\\x', hostLocal: true },
    { value: 'ssh:///home/ada/x', hostLocal: true },
    { value: 'https://~/x', hostLocal: true },
    // The scheme list holds real network schemes only.
    { value: 'auth://C:/Users/Ada', hostLocal: true },
    { value: 'aws://C:/Users/Ada', hostLocal: true },
    { value: 'flow://C:/Users/Ada', hostLocal: true },
    { value: 'news://C:/Users/Ada', hostLocal: true },
    { value: 'views://C:/Users/Ada', hostLocal: true },
    { value: 'k8s://C:/Users/Ada', hostLocal: true },
    { value: 'docusaurus://C:/Users/Ada', hostLocal: true },
    { value: 'websocket://C:/Users/Ada', hostLocal: true },
    { value: 'ssh2:/home/ada', hostLocal: true },
    { value: 'file:///home/ada', hostLocal: true },
    { value: 'smb://host/share', hostLocal: true },
    // Home-relative paths.
    { value: '~/.ssh/id_rsa', hostLocal: true },
    { value: '~/x', hostLocal: true },
    { value: '~root/x', hostLocal: true },
    { value: '~_svc/x', hostLocal: true },
    { value: 'Two boxes cost ~5 EUR a month.', hostLocal: false },
    { value: 'That is ~5/6 of the total.', hostLocal: false },
    // A nested hosted URL in a query or fragment stays visible; a local path in
    // a query or fragment value is host-local (fix round 5).
    { value: 'https://example.com/view?u=https://other.example/x', hostLocal: false },
    { value: 'https://example.com/view#u=https://other.example/x', hostLocal: false },
    { value: 'https://host/x?path=C:\\Users\\Ada', hostLocal: true },
    { value: 'https://host/v1/sizes#aC:\\Users\\Ada', hostLocal: true },
    { value: 'https://host/a?b=C:/Users/Ada', hostLocal: true },
    { value: 'https://example.com/view?next=/home/ada', hostLocal: true },
    // Fix round 8: a drive path written with a doubled backslash, inside a URL
    // token. Main's drive form read it; the token scan used to cut the token at
    // the `\\` and print it.
    { value: 'https://host/x?p=C:\\\\Users', hostLocal: true },
    { value: 'https://host/C:\\\\Users', hostLocal: true },
    { value: 'https://host/x#p=C:\\\\Users', hostLocal: true },
    { value: 'https://host/x?u=https://o/C:\\\\Users', hostLocal: true },
    { value: 'https://C:\\\\Users', hostLocal: true },
    // Fix round 8, DECIDE-1: the accepted route widening. A punctuation-strip
    // that leaves a trailing slash is still a server route, not a disk path.
    { value: '/v1/sizes/.', hostLocal: false },
    { value: '/v1/sizes/)', hostLocal: false },
    { value: '/app/billing/)', hostLocal: false },
    { value: '/v1/sizes.x', hostLocal: true },
    // The builder's next step from the re-check: an `=` in the path after an
    // authority carries a drive-less POSIX path.
    { value: '9_:aws k8s\uFEFFhttps+git://views.ws=/flowssh2', hostLocal: true },
    // A Unicode whitespace character separates a token exactly as a space does.
    { value: '\u00a0/Users/Ada/.ssh/id_rsa', hostLocal: true },
    { value: '\u3000/home/ada', hostLocal: true },
    { value: '\ufeffC:\\Users\\Ada', hostLocal: true },
    { value: '\u00a0~/x', hostLocal: true },
    // The hosted places that must stay.
    { value: 'git+ssh://git@host/repo', hostLocal: false },
    { value: 'ssh://git@github.com:22/org/repo.git', hostLocal: false },
    { value: 'https://opencloudbox.dev/app/billing', hostLocal: false },
  ]

  it.each(CORPUS)('agrees on whether a value is host-local: $value', ({ value, hostLocal }) => {
    const outputRedacted = redactForOutput(value)
    const outputHidIt =
      typeof outputRedacted === 'string' && outputRedacted.includes('[LOCAL_PATH]')
    const found = findSensitiveMaterial(value)
    const schemaRefused = !RedactedDetailsSchema.safeParse({ nextStep: value }).success

    expect(hasHostLocalPath(value)).toBe(hostLocal)
    expect(found.some((finding) => finding.kind === 'local-path')).toBe(hostLocal)
    // `redactForOutput` hides a local path exactly when one is present. A value
    // that is host-local and made only of the path becomes the whole marker; a
    // value with prose keeps the prose around it.
    expect(outputHidIt).toBe(hostLocal)
    expect(schemaRefused).toBe(hostLocal)
  })

  it('agrees on a few thousand random strings built from the rule characters', () => {
    const atoms = [
      '/',
      '//',
      '\\',
      '\\\\',
      ':',
      '.',
      '-',
      '+',
      'a',
      'C',
      'A',
      '9',
      ' ',
      // Whitespace that is not ASCII: every one of these is `/^\s$/`, so it
      // separates a token exactly as a space does.
      '\u00a0',
      '\u1680',
      '\u2000',
      '\u2028',
      '\u2029',
      '\u3000',
      '\ufeff',
      '"',
      "'",
      '`',
      '(',
      '=',
      // Query and fragment separators: a path behind them is read by the
      // query-value rule, which must agree with the other three classifiers.
      '?',
      '#',
      '&',
      'file',
      'smb',
      'ftp',
      'http',
      'https',
      'ssh',
      'git',
      'ws',
      'wss',
      // Schemes that are not schemes: the words the scheme list used to hold
      // beside the real ones, and a scheme whose name ends in a digit.
      'auth',
      'aws',
      'flow',
      'news',
      'views',
      'k8s',
      'oauth',
      'ssh2',
      'app',
      'v1',
      'sizes',
      'billing',
      'home',
      'share',
      'host',
      'server',
      '_',
      '~',
    ]
    const value = fc
      .array(fc.constantFrom(...atoms), { minLength: 1, maxLength: 24 })
      .map((parts) => parts.join(''))
    fc.assert(
      fc.property(value, (text) => {
        const hostLocal = hasHostLocalPath(text)
        const found = findSensitiveMaterial(text).some((f) => f.kind === 'local-path')
        const redacted = redactForOutput(text)
        const outputHidIt = typeof redacted === 'string' && redacted.includes('[LOCAL_PATH]')
        const schemaRefused = !RedactedDetailsSchema.safeParse({ nextStep: text }).success
        expect(found).toBe(hostLocal)
        expect(outputHidIt).toBe(hostLocal)
        expect(schemaRefused).toBe(hostLocal)
      }),
      { numRuns: 4_000 },
    )
  })

  /**
   * The re-check's hold: the scanner's token-start separator set was ASCII
   * only, so a path preceded by U+00A0, U+3000, U+FEFF or any other non-ASCII
   * whitespace was never seen. Each whitespace character `/^\s$/` matches, by
   * code point, must separate a token exactly as an ASCII space does.
   */
  it('treats every Unicode whitespace character as a token separator', () => {
    const WHITESPACE = [
      0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004,
      0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
      0xfeff,
    ] as const
    const PATHS = [
      '/home/ada',
      '/Users/Ada/.ssh/id_rsa',
      'C:\\Users\\Ada',
      '\\\\server\\share\\x',
      '//server/share/x',
      '~/x',
      '~root/x',
    ] as const
    for (const code of WHITESPACE) {
      const separator = String.fromCharCode(code)
      // The set is exact: `/^\s$/` matches this character and nothing else in
      // the same position does.
      expect(/^\s$/u.test(separator)).toBe(true)
      for (const path of PATHS) {
        const value = `${separator}${path}`
        expect(hasHostLocalPath(value), `U+${code.toString(16)} before ${path}`).toBe(true)
        expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
        expect(redactForOutput(value)).toContain('[LOCAL_PATH]')
        expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
      }
    }
  })
})

/**
 * The permanent differential against `origin/main`: every string main hides,
 * this branch hides too — with one documented exception, the owner's
 * fix-round-8 DECIDE-1.
 *
 * The rule is pinned by freezing main's expressions here, character for
 * character (`MAIN_HOST_PATH_TOKEN`, `MAIN_LOCAL_PATH_BASE`, both from
 * `src/security/route-path.ts` on main, and main's `withoutSentenceEnd` and
 * no-trailing-slash template match in `stripSentenceEndForMain` and
 * `isServerRoutePathForMain`), so the property does not change when the
 * branch's own rule does; a string this branch stops hiding fails the run.
 *
 * The generator places a local-path shape in *every position* a URL has — the
 * path itself, a later path segment, a query name, a query value, a second
 * query value, a bare query piece, a fragment, a fragment value, a bare
 * fragment piece, a nested URL's query and fragment, and a value after an `=`
 * in the path — under every hosted scheme and authority shape, plus the
 * shapes the round-6 reviewer named (a single-slash hosted scheme inside a
 * value, a lone `/` value, drive and UNC paths in bare query and fragment
 * pieces, fragment-only URLs and nested URLs), and, since fix round 8, a drive
 * path written with a doubled backslash in every one of those positions. It
 * runs 50,000 cases on every CI run and accepts `PROPERTY_RUNS` to raise the
 * count offline.
 *
 * **The documented exceptions.** `mainHidesLocalPath` answers "main is sure
 * this is host-local", and the branch is allowed to disagree in exactly two
 * directions:
 *
 * - a server route with one trailing slash (gap 3: `/v1/sizes/` is the sizes
 *   page), which main did not match; and
 * - a route whose punctuation strip leaves a trailing slash (`/v1/sizes),`
 *   strips to `/v1/sizes`, which main matched itself; `/v1/sizes/.`,
 *   `/v1/sizes/)` and `/app/billing/)` strip to a path ending in `/`, which
 *   main did not match). The second direction is the owner's fix-round-8
 *   DECIDE-1: these are API routes and web-app pages, not places on a disk.
 *   `isServerRoutePathForMain` freezes main's rule — the same strip, then a
 *   template match with no trailing slash — so these tokens are not set aside
 *   there, and `isDocumentedRouteWidening` is the only exception the property
 *   allows.
 */
describe('every string main hides, this branch hides too', () => {
  // main's `HOST_PATH_TOKEN` and `LOCAL_PATH_BASE`, verbatim.
  const MAIN_HOST_PATH_TOKEN =
    /(?:[A-Za-z]:\\[^\s"']*|[A-Za-z]:\/(?!\/)[^\s"']*|\\\\[^\\]+\\[^\s"']*|(?:^|[\s"'`(=])\/(?!\/)(?:[^\s"']+|$))/g
  const MAIN_LOCAL_PATH_BASE = /(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\|(?:^|[\s"'`(=])\/(?!\/)(?:\S|$))/

  /**
   * main's `hasHostLocalPath`, frozen: the token rule, server routes set
   * aside, then the base rule on each token.
   */
  function mainHidesLocalPath(value: string): boolean {
    for (const match of value.matchAll(MAIN_HOST_PATH_TOKEN)) {
      const token = match[0]
      if (!MAIN_LOCAL_PATH_BASE.test(token)) continue
      if (isServerRouteTokenForMain(token)) continue
      return true
    }
    return false
  }

  /**
   * `mainHidesLocalPath`, but a token that lies inside a `[LOCAL_PATH]` marker
   * is skipped, exactly as the branch's own backstop skips it: the marker holds
   * a shape main's rule would flag, and hiding text that already says "hidden"
   * is not a leak. This is the *output* assertion's rule for that one reason.
   * The input assertion above keeps the unskipped rule.
   */
  function mainHidesPrintedLocalPath(value: string): boolean {
    const marker = '[LOCAL_PATH]'
    const markers: number[] = []
    for (let at = value.indexOf(marker); at !== -1; at = value.indexOf(marker, at + 1)) {
      markers.push(at)
    }
    let next = 0
    for (const match of value.matchAll(MAIN_HOST_PATH_TOKEN)) {
      const token = match[0]
      if (!MAIN_LOCAL_PATH_BASE.test(token)) continue
      if (isServerRouteTokenForMain(token)) continue
      if (isDocumentedRouteWidening(token)) continue
      const start = match.index
      const end = start + token.length
      while (next < markers.length && (markers[next] as number) + marker.length <= start) next += 1
      const at = markers[next]
      if (at !== undefined && at < end && at + marker.length > start) continue
      return true
    }
    return false
  }

  /**
   * main's `withoutSentenceEnd`, frozen: the same character run and the same
   * one-period limit as the branch's (main's expressions are unchanged here),
   * re-implemented rather than imported because `isServerRoutePath` on this
   * branch applies its own rule after the strip.
   */
  function stripSentenceEndForMain(path: string): string {
    const run = /[)\].,;:!?`]+$/.exec(path)?.[0]
    if (run === undefined) return path
    if (run.split('.').length - 1 > 1) return path
    return path.slice(0, path.length - run.length)
  }

  /**
   * main's `isServerRoutePath`, frozen: a segment-exact template match with no
   * trailing-slash relaxation. The template list, `PARAMETER_SEGMENT` and
   * `IDENTIFIER_SEGMENT` are main's, unchanged by this branch, so the branch's
   * `isServerRoutePath` answers main's question for a path with no trailing
   * slash; main rejected a trailing slash, so such a path never matches here.
   */
  function isServerRoutePathForMain(path: string): boolean {
    const stripped = stripSentenceEndForMain(path)
    return !stripped.endsWith('/') && isServerRoutePath(stripped)
  }

  /**
   * main's `isServerRouteToken`, frozen: the leading separator and backtick
   * come off, then the path rule above. Main accepted neither the branch's
   * trailing-slash relaxation (`/v1/sizes/`) nor the punctuation strip that
   * leaves one (`/v1/sizes/.` strips to `/v1/sizes/`), so both are what
   * `isDocumentedRouteWidening` names.
   */
  function isServerRouteTokenForMain(token: string): boolean {
    return isServerRoutePathForMain(token.replace(/^[\s"'`(=]+/, '').replace(/`$/, ''))
  }

  /**
   * True when a token main flags is one of the two owner-accepted widenings:
   * a route with one trailing slash, or a route that only matches after the
   * sentence punctuation a token carries is stripped because the strip leaves a
   * trailing slash (`/v1/sizes/.`, `/app/billing/)` both strip to a path ending
   * in `/`). The second is the DECIDE-1 widening: main's strip ran first in its
   * rule, but its template match rejected the trailing slash, so main hid these.
   *
   * A token that matches no template without the widening (`/v1/sizes.x`,
   * `/v1/sizes//`, `/app/elsewhere).`) returns false, so the property still
   * fails if the branch stops hiding it.
   */
  function isDocumentedRouteWidening(token: string): boolean {
    const path = stripSentenceEndForMain(token.replace(/^[\s"'`(=]+/, '').replace(/`$/, ''))
    // A path only names a route after the trailing slash comes off: one slash
    // is the branch's `matchesTemplate` relaxation. Exactly one: the route
    // before it must not end in `/` itself, or `/v1/sizes//` would be exempt.
    // This is the production `isDocumentedRouteWidening` exactly.
    if (!path.endsWith('/')) return false
    const route = path.slice(0, -1)
    if (route.endsWith('/')) return false
    return isServerRoutePath(route)
  }

  /**
   * True when every token main flags is a documented route widening, so the
   * branch keeping the value whole is not a miss. Tokens are main's own
   * (`MAIN_HOST_PATH_TOKEN`), not the branch's, so a string the branch fails to
   * tokenize at all still fails the property.
   */
  function mainHidesOnlyDocumentedRoutes(value: string): boolean {
    for (const match of value.matchAll(MAIN_HOST_PATH_TOKEN)) {
      if (!MAIN_LOCAL_PATH_BASE.test(match[0])) continue
      if (isServerRouteTokenForMain(match[0])) continue
      if (isDocumentedRouteWidening(match[0])) continue
      return false
    }
    return true
  }

  /** The differential's actual invariant, with its one documented exception. */
  function branchMeetsDifferential(value: string): boolean {
    return (
      !mainHidesLocalPath(value) || hasHostLocalPath(value) || mainHidesOnlyDocumentedRoutes(value)
    )
  }

  const LOCAL_PATHS = [
    '/home/ada',
    '/Users/Ada/.ssh/id_rsa',
    'C:\\Users\\Ada',
    'C:/Users/Ada',
    'C://Users/Ada',
    // Fix round 8: a drive path written with a doubled backslash
    // (`C:\\Users`, two literal backslashes), which main's drive form
    // `[A-Za-z]:\\[^\s"']*` read and the URL token scan used to cut at.
    'C:\\\\Users\\Ada',
    'C:\\\\Users',
    'D:\\\\data\\x',
    'C:\\\\',
    '\\\\server\\share\\x',
    '//server/share/x',
    '~/x',
    '~/.ssh/id_rsa',
    '~root/x',
  ] as const

  const HOSTED = ['https', 'http', 'ssh', 'git', 'ws', 'wss', 'git+ssh'] as const
  const NON_HOSTED = [
    'file',
    'smb',
    'ftp',
    'vscode',
    'nfs',
    's3',
    'gs',
    'oauth',
    'ssh2',
    'urn',
    'mailto',
    'tel',
    'data',
    'about',
    'tag',
    'magnet',
    'news',
    'javascript',
    'chrome',
    'view-source',
    'openid',
  ] as const
  const QUERY_NAMES = [
    'q',
    'u',
    'next',
    'path',
    'uri',
    'redirect',
    'target',
    'x',
    'tenant',
  ] as const
  const HOSTED_URLS = [
    'https://host/x',
    'https://host/v1/sizes',
    'http://localhost:8080/docs',
    'https://opencloudbox.dev/app/billing',
    'wss://gateway.example/stream',
  ] as const

  /** A value that names a place on this disk, in one of the shapes main hid. */
  const localValue = fc.constantFrom(
    ...LOCAL_PATHS,
    ...LOCAL_PATHS.map((path) => `${path}?x=1`),
    ...LOCAL_PATHS.map((path) => `${path}#top`),
  )

  /**
   * Every separator main's `LOCAL_PATH_BASE` accepted before a rooted POSIX
   * path: each character `/^\s$/` matches, `"`, `'`, the backtick, `(` and `=`
   * (its `(?:^|[\s"'`(=])` alternative). Inside a URL token the whitespace and
   * the quotes end the token, so the separators that can sit *between* two
   * parts of one token are `(`, the backtick and `=`; the rest are exercised as
   * values of their own, where main read the separator and the path after it.
   *
   * Fix round 9: the generator placed a local path only at a value's start, so
   * a path behind `(` or a backtick inside a token (`?q=v(/home/ada`,
   * `https://host/a`/home/ada`) was never tried and the invariant missed it.
   */
  const SEPARATOR_CODES = [
    0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004,
    0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
  ] as const
  const MAIN_SEPARATORS = [
    ...SEPARATOR_CODES.map((code) => String.fromCharCode(code)),
    '"',
    "'",
    '`',
    '(',
    '=',
  ] as const

  /** A rooted POSIX path behind one of main's separators, in a value. */
  const rootedAfterSeparator = fc
    .tuple(
      fc.constantFrom(...MAIN_SEPARATORS),
      fc.constantFrom('/home/ada', '/Users/Ada/.ssh/id_rsa', '/tmp/x', '/'),
    )
    .map(([separator, path]) => `${separator}${path}`)

  /**
   * A URL part with a rooted path behind a separator and, for half the cases, a
   * `\\` earlier in the token — the round-8 token rule now reads the whole
   * token through a doubled backslash, so a path behind `(` or a backtick in
   * that token is the shape the reviewer's HOLD-1 named.
   */
  const separatorInToken = fc.oneof(
    rootedAfterSeparator,
    rootedAfterSeparator.map((value) => `v${value}`),
    rootedAfterSeparator.map((value) => `x=${value}`),
    rootedAfterSeparator.map((value) => `a=v${value}`),
    rootedAfterSeparator.map((value) => `a\\\\b${value}`),
    rootedAfterSeparator.map((value) => `a\\\\b?v=${value}`),
    rootedAfterSeparator.map((value) => `x/a\\\\b${value}`),
    rootedAfterSeparator.map((value) => `/x${value}`),
  )

  /** A whole URL: a hosted scheme, an authority shape, and a path. */
  /**
   * Fix round 10 widened both lists with the shapes the round-9 review found
   * leaking: an authority that starts with `~` (`~x`, `~@host`, `~user@host` —
   * `localPathSpanInUrl` returned "not a path" for the whole `~`-leading path
   * without reading behind a separator) and a path that starts with three or
   * four slashes (`///x`, `////x` — the POSIX-UNC spelling only reads two).
   */
  const AUTHORITIES = [
    '',
    'host',
    'host:8080',
    'user@host',
    'api.example.test',
    '~x',
    '~',
    '~@host',
    '~user@host',
  ] as const
  const URL_PATHS = ['/x', '/v1/sizes', '/a/b', '', '/app/billing', '///x', '////x'] as const
  const hostedUrl = fc
    .tuple(
      fc.constantFrom(...HOSTED),
      fc.constantFrom(...AUTHORITIES),
      fc.constantFrom(...URL_PATHS),
    )
    .map(([scheme, authority, path]) => `${scheme}://${authority}${path}`)

  /** A nested URL: a hosted URL whose query value is a local shape. */
  const nestedUrl = fc
    .tuple(hostedUrl, fc.constantFrom(...QUERY_NAMES), localValue)
    .map(([url, name, value]) => `${url}?${name}=${value}`)

  /**
   * Everything a URL can carry: a value that is a local path, a nested URL, a
   * fragment-only URL, a single-slash scheme, a non-hosted scheme, a lone `/`,
   * a drive or UNC path in a bare piece, or a label scheme.
   */
  const urlPart = fc.oneof(
    localValue,
    // Fix round 9: a rooted path behind one of main's separators, inside the
    // token and in every URL position this generator splices a part into.
    separatorInToken,
    nestedUrl.map((url) => `u=${url}`),
    fc
      .constantFrom(...HOSTED)
      .chain((scheme) =>
        fc.constantFrom(...LOCAL_PATHS.map((path) => `${scheme}:${path}`)).map((value) => value),
      ),
    fc
      .constantFrom(...NON_HOSTED)
      .chain((scheme) =>
        fc
          .constantFrom(
            `${scheme}:rest`,
            `${scheme}:/x`,
            `${scheme}://host/x`,
            `${scheme}://C:/Users/Ada`,
            `${scheme}:C:/Users/Ada`,
          )
          .map((text) => `x=${text}`),
      ),
    fc.constantFrom('q=/'),
    fc.constantFrom('q=//'),
    fc.constantFrom('/C:\\Users\\Ada'),
    fc.constantFrom('/C:/Users/Ada'),
    fc.constantFrom('C:\\Users\\Ada'),
    fc.constantFrom('C:/Users/Ada'),
    fc.constantFrom('\\\\server\\share\\x'),
    fc.constantFrom('//server/share/x'),
    fc.constantFrom('/'),
    fc.constantFrom('#/home/ada'),
    fc.constantFrom(...LOCAL_PATHS.map((path) => `file://${path}`)).map((value) => `u=${value}`),
    fc.constantFrom(...HOSTED_URLS),
    // Fix round 7's generator shapes.
    //
    // A URL with two or more host-local values: `?a=/home/ada&b=/home/bob`,
    // and a drive path in the path plus a POSIX value in the query. A rewrite
    // that hides only the first span prints the second.
    fc.constantFrom(
      '?a=/home/ada&b=/home/bob',
      '?a=C:\\Users\\Ada&b=/home/bob',
      '?path=/home/ada&next=/Users/Ada/.ssh/id_rsa',
      '/C:/Users/Ada?a=/home/bob',
      '/a/C:/Users/Ada?b=C:\\Users\\Bob&c=/home/cid',
      '#a=/home/ada&b=/home/bob',
    ),
    // A value after a second `=` (`?u==/home/ada`, `?a=x=/home/ada`): main's
    // separator rule saw a rooted path behind any `=`, so a walk that reads
    // only the first `=` value misses it.
    fc.constantFrom('u==/home/ada', 'a=x=/home/ada', 'u=x=C:\\Users\\Ada', 'p=1&u=x=/home/bob'),
    // A label scheme with an authority. Main hid the `=/` token inside
    // `urn://=/`, and its UNC form hid the host in `urn://\\MY FILESERVER\…`;
    // both must stay hidden. A label under an ordinary value stays visible.
    fc.constantFrom(
      'urn://=/',
      'mailto://=/',
      'data://=/',
      'URN://=/',
      'urn://\\\\MY FILESERVER\\share',
      'urn://x=/home/ada',
      'urn:foo=/home/ada',
      'urn://=home/ada',
    ),
    // A UNC host name with a space inside a URL token: the token must not be
    // cut at the space, or only `\\MY` is hidden and the rest prints.
    fc.constantFrom(
      'https://host/\\\\MY FILESERVER\\project\\secret.txt',
      'http://\\\\',
      'https://host/x?u=\\\\MY FILESERVER\\project\\secret.txt',
      'https://host/x?path=/home/ada&u=\\\\MY FILESERVER\\share',
    ),
    // Fix round 8's generator shapes: a drive path written with a doubled
    // backslash, in the authority position and as the host of a nested URL.
    // The URL token scan used to stop at a `\\` with no closing backslash and
    // cut the token there, so the rest printed.
    fc.constantFrom(
      'https://C:\\\\Users',
      'ssh://C:\\\\Users',
      'git://C:\\\\',
      'https://host/x?u=https://C:\\\\Users',
      'https://host/x?u=wss://D:\\\\data\\x',
      'https://host/x?p=C:\\\\Users&b=1',
      'https://host/x#p=C:\\\\Users',
      'https://host/x?q=1&C:\\\\Users',
    ),
    // Fix round 10's generator shapes. A UNC host run split by `?` (main read
    // the whole token as one string, so `a\\b?c\\d` was one `\\host\share`
    // run there), the `~`-leading authority and the three- or four-slash path
    // in a part position, and the same shapes with a separator inside them.
    fc.constantFrom(
      'a\\\\b?c\\\\d',
      'ssh://a\\\\b?c\\\\d',
      'https://a\\\\b?c\\\\d',
      'wss://a\\\\b?v==smb://a\\\\b?v=',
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
      'a\\\\b?c\\\\d&x=1',
      'a\\\\b?c\\\\d#top',
      'x=1&a\\\\b?c\\\\d',
      'a\\\\b#c\\\\d',
      'https://~x(/home/ada&x=1',
      'https://~user@host(/home/ada?q=1',
    ),
    // Fix round 11: an ampersand inside the UNC host run, before its closing
    // backslash — not an `&` after an already complete UNC path.
    fc.constantFrom('a\\\\b&c\\\\d', '\\\\FILESERVER&share\\secret'),
  )

  /** A URL with the part in one of its positions. */
  const urlWithPart = fc.tuple(hostedUrl, urlPart, fc.nat(9)).map(([url, part, position]) => {
    switch (position) {
      case 0:
        return `${url}?${part}`
      case 1:
        return `${url}#${part}`
      case 2:
        return `${url}?q=1&${part}`
      case 3:
        return `${url}#${part}&x=1`
      case 4:
        return `${url}?${part}#top`
      case 5:
        return `${url}?u=${url}?${part}`
      case 6:
        return `${url}#u=${url}?${part}`
      case 7:
        return `${url}/${part}`
      case 8:
        return `${url}?=1&${part}&=2`
      default:
        return `${url}#${part}`
    }
  })

  /** The review's shapes as a whole value, not only inside a URL. */
  const standalone = fc.oneof(
    localValue,
    fc.constantFrom(
      ...LOCAL_PATHS.map((path) => `See ${path} for the log.`),
      ...LOCAL_PATHS.map((path) => `\u00a0${path}`),
      'https://host/x?u=https:/home/ada',
      'https://host/x#file:///home/ada',
      '#~/x',
      '#smb://host/share',
      '#//server/share',
      '#/home/ada',
      'https://host/x#/',
      'https://host/x?q=/',
      'https://host/x?/C:\\Users\\Ada',
      'https://host/x#/C:/Users/Ada',
      'https://api.example.test?tenant=urn:uuid:1234',
      // Round 7's shapes as whole values too, so the token classifier sees
      // them directly and not only as part of a larger URL.
      'urn://=/',
      'mailto://=/',
      'data://=/',
      'URN://=/',
      'urn://\\\\MY FILESERVER\\share',
      'https://host/\\\\MY FILESERVER\\project\\secret.txt',
      'http://\\\\',
      'https://host/x?a=/home/ada&b=/home/bob',
      'https://host/x?u==/home/ada',
      // Fix round 8's shapes as whole values too: the reviewer's four
      // examples, plus the accepted route widening (DECIDE-1).
      'https://host/x?p=C:\\\\Users',
      'https://host/C:\\\\Users',
      'https://host/x#p=C:\\\\Users',
      'https://host/x?u=https://o/C:\\\\Users',
      '/v1/sizes/.',
      '/v1/sizes/)',
      '/app/billing/)',
      // A route-shaped path the widening must not reach: the differential's
      // exception has to leave it a miss.
      '/v1/sizes.x',
      '/v1/sizes//',
      '/app/elsewhere).',
      // Fix round 9's shapes, verbatim: the reviewer's HOLD-1 inputs. A
      // rooted path after `(` or a backtick inside a URL token — with a `\\`
      // earlier in the token and without — which main hid and round 8 printed.
      'https://host/a\\\\b(/home/ada',
      'https://host/a\\\\b#(/home/ada',
      'https://host/a\\\\b=(/home/ada',
      'https://host/a\\\\b#`/home/ada',
      'https://h\\\\(/home/ada',
      'https://host/a#(/home/ada',
      'https://host/a?q=(/home/ada',
      'https://host/a#`/home/ada',
      'https://host/a(/home/ada',
      // Fix round 10's shapes, verbatim: the reviewer's 14 inputs. Every one
      // was hidden by main and printed by round 9.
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
      // Fix round 11's reviewed whole values: the shortest host run crossing
      // `&`, and a named fileserver/share run crossing it.
      'http://?\\\\&\\',
      'http://?\\\\FILESERVER&share\\secret',
    ),
    urlWithPart,
  )

  const value = fc.oneof(standalone, urlWithPart, fc.constant(''), fc.constant('/'))

  /**
   * Independent cross-check: do not reuse the URL-part assembly above. Every
   * case embeds a path-shaped atom between independently chosen prose, hosted
   * URL and query/fragment prefixes. Many cases therefore reach main's frozen
   * oracle, which the counter below proves rather than assuming.
   */
  const independentPathBiasedValue = fc
    .tuple(
      fc.oneof(
        fc.constantFrom('', 'see ', 'target=', 'https://host/x?next=', 'https://host/x#'),
        fc.string({ maxLength: 8 }),
      ),
      fc.constantFrom(
        '/home/ada',
        '/Users/Ada/.ssh/id_rsa',
        '/v1/sizes',
        '/v1/sizes/.',
        '/app/elsewhere/',
        'C:\\Users\\Ada',
        'C://Users/Ada',
        '\\\\server\\share\\x',
        '//server/share/x',
        '~/x',
      ),
      fc.oneof(
        fc.constantFrom('', '.', ' then', '?x=1', '&next=/tmp/next'),
        fc.string({ maxLength: 8 }),
      ),
    )
    .map(([prefix, path, suffix]) => `${prefix}${path}${suffix}`)

  // biome-ignore lint/complexity/useLiteralKeys: TS4111 needs the indexed form here
  const RUNS = Number(process.env['PROPERTY_RUNS'] ?? '50000')

  /**
   * The invariant on the *input*: every string main hides, this head hides too
   * — except the owner's documented route widening (one trailing slash, or a
   * sentence-punctuation strip that still leaves a template). This was round
   * 6's whole property, and on its own it cannot see a leak the rewrite
   * introduces in the output.
   */
  it(`hides every string main hides (${RUNS.toLocaleString('en-US')} cases)`, () => {
    let misses = 0
    let firstMiss = ''
    fc.assert(
      fc.property(value, (text) => {
        if (!branchMeetsDifferential(text)) {
          misses += 1
          if (firstMiss === '') firstMiss = text
        }
      }),
      { numRuns: RUNS, seed: 0x9e3779b9 },
    )
    expect(misses, `first missed string: ${JSON.stringify(firstMiss)}`).toBe(0)
  })

  it('cross-checks both invariants with an independent path-biased generator', () => {
    let mainFlagged = 0
    fc.assert(
      fc.property(independentPathBiasedValue, (text) => {
        if (mainHidesLocalPath(text)) mainFlagged += 1
        expect(branchMeetsDifferential(text), JSON.stringify(text)).toBe(true)
        const output = String(redactForOutput(text))
        expect(hasHostLocalPath(output), `output of ${JSON.stringify(text)}`).toBe(false)
        expect(mainHidesPrintedLocalPath(output), `output of ${JSON.stringify(text)}`).toBe(false)
      }),
      { numRuns: 5_000, seed: 0x51f15e },
    )
    // The cross-check must not be vacuous: at least a fifth of its cases reach
    // main's path oracle, regardless of how the surrounding prose was generated.
    expect(mainFlagged).toBeGreaterThan(1_000)
  })

  /**
   * The invariant on the *output*: for every generated string, what
   * `redactForOutput` prints holds nothing host-local under this head's own
   * classifier and nothing host-local under main's frozen rule. This is the
   * property round 6 lacked: its check ran on the input only, so a rewrite that
   * left a second local value in place still passed.
   *
   * The same documented route widening is set aside for the output: a printed
   * API route (`/v1/sizes/.`, `/app/billing/)`) is visible text, and printing
   * it cannot leak a disk path. Any token main flags that is *not* one of the
   * documented widenings is still a leak when printed.
   */
  it(`prints no host-local path, under either rule (${RUNS.toLocaleString('en-US')} cases)`, () => {
    let leaks = 0
    let firstLeak = ''
    fc.assert(
      fc.property(value, (text) => {
        const output = String(redactForOutput(text))
        const leaked = hasHostLocalPath(output) || mainHidesPrintedLocalPath(output)
        if (leaked) {
          leaks += 1
          if (firstLeak === '') firstLeak = `${JSON.stringify(text)} -> ${JSON.stringify(output)}`
        }
      }),
      { numRuns: RUNS, seed: 0x9e3779b9 },
    )
    expect(leaks, `first leak: ${firstLeak}`).toBe(0)
  })

  it('agrees with `redactForOutput` on the input, and the output stays clean', () => {
    fc.assert(
      fc.property(value, (text) => {
        const redacted = redactForOutput(text)
        // Whatever main hid, output hid too, except the documented route
        // widening — which is printed whole, so "not the same string" is not
        // the assertion; `branchMeetsDifferential` states the exception.
        if (!branchMeetsDifferential(text)) expect(redacted).toBe(text)
        // The two definition sites agree: a string the classifier calls
        // host-local is redacted by output, and one it clears prints whole.
        if (hasHostLocalPath(text)) expect(String(redacted)).toContain('[LOCAL_PATH]')
        else expect(redacted).toBe(text)
        // The output check is repeated here so a failure also names the input
        // string, which the counting test above only does for the first one.
        // The documented route widening is set aside here too: a printed route
        // is visible text, not a hidden disk path.
        const output = String(redacted)
        expect(hasHostLocalPath(output), `output of ${JSON.stringify(text)}`).toBe(false)
        expect(mainHidesPrintedLocalPath(output), `output of ${JSON.stringify(text)}`).toBe(false)
      }),
      { numRuns: RUNS, seed: 0x9e3779b9 },
    )
  })

  /**
   * Fix round 10, part C, witness 1: the backstop is stable under main's rule.
   * Hiding every token main flags leaves a string main's rule no longer flags,
   * so a caller that runs the backstop once is done: the `[LOCAL_PATH]` marker
   * it writes is never re-matched, and the DECIDE-1 widening it leaves visible
   * stays exempt. Zero leaks over the run.
   *
   * This is idempotence, not the leak invariant — the output property above is
   * the invariant, and it runs the head's rule first. What this pins is that
   * the second half (part A) cannot itself recreate a flagged token, which is
   * the failure mode a backstop has: a marker that looks like a path.
   *
   * The brief's part-C witness (i) — part B reverted, part A in, the real
   * module — measured the output property at zero leaks over 200,000 cases;
   * see the PR body for both witness counts.
   */
  it(`backstops every generated string clean under main’s rule (${RUNS.toLocaleString('en-US')} cases)`, () => {
    let leaks = 0
    let firstLeak = ''
    fc.assert(
      fc.property(value, (text) => {
        const backed = hideMainLocalPaths(text)
        if (mainHidesPrintedLocalPath(backed)) {
          leaks += 1
          if (firstLeak === '') firstLeak = `${JSON.stringify(text)} -> ${JSON.stringify(backed)}`
        }
      }),
      { numRuns: RUNS, seed: 0x9e3779b9 },
    )
    expect(leaks, `first leak: ${firstLeak}`).toBe(0)
  })

  /**
   * Fix round 10, part C, witness 2: the generator sees the round-9 shapes. If
   * the head printed any of the 14 reviewed strings unchanged — the state with
   * parts A and B both off — the output property above would count it a leak
   * under main's frozen rule. All 14 must be flagged by that rule, so the
   * generator's new atoms are shapes the invariant can actually fail on; and
   * the same rule must be blind to their benign neighbours, so the check is not
   * simply "everything is hidden".
   *
   * The brief's part-C witness (ii) measured the count against the real module
   * with part A disabled and part B reverted: the output property failed with
   * 3,181 leaks over 200,000 cases, the first being `https://///x(/home/ada`.
   */
  it('flags every round-9 shape under main’s rule, and only those', () => {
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
    expect(REVIEWED).toHaveLength(14)
    for (const shape of REVIEWED) {
      expect(mainHidesLocalPath(shape), shape).toBe(true)
      expect(redactForOutput(shape), shape).not.toBe(shape)
    }
    for (const benign of [
      'https://~user@host/x',
      'https://///x',
      'https://////x/y',
      'ssh://a\\\\b?c=1',
      'https://host/x?a\\\\b?c=1',
    ]) {
      expect(mainHidesLocalPath(benign), benign).toBe(false)
    }
  })
})

/**
 * The reviewer's decision 4 restated as a unit rule: a `word:rest` value is a
 * disk location only when its rest looks like a path, and a whole URL is never
 * replaced because one of its query values is a label. `isLocalPathValue` is
 * internal to the module, so the rule is pinned through the three public
 * classifiers, which all read a query value the same way.
 */
describe('a query value decides by its own shape, never the URL’s', () => {
  it.each([
    'https://api.example.test?tenant=urn:uuid:1234',
    'https://api.example.test/authorize?login_hint=mailto:ada@example.com',
    'https://api.example.test/cb?next=urn:example:tenant&state=abc',
    'https://api.example.test/x?z=tel:+15550100',
  ])('keeps an issuer persistable when its query value is a label: %s', async (issuer) => {
    // The persistence guard and the schema read the same classifier, so an
    // issuer like this must be accepted and printed unchanged.
    const { AuthMetadataSchema, isPersistableAuthMetadata } = await import(
      '../../src/auth/metadata.js'
    )
    const candidate = AuthMetadataSchema.parse({
      clientId: 'ocb_cli',
      expiresAt: null,
      identity: { accountId: 'default', kind: 'hosted-oauth', provider: 'ocbox' },
      issuer,
      schemaVersion: 1,
      scopes: ['source:read'],
      updatedAt: '2026-09-11T12:00:00.000Z',
    })
    expect(isPersistableAuthMetadata(candidate)).toBe(true)
    expect(redactForOutput(issuer)).toBe(issuer)
  })
})

/**
 * Decision 4: `urn:uuid:…`, `mailto:…`, `tel:`, `data:`, `about:`, `tag:`,
 * `magnet:`, `news:`, `javascript:`, `chrome:`, `view-source:` and
 * `openid:profile` are labels, not disk locations, so they stay visible — and
 * so does an issuer whose query value is one. Any other `word:rest` value is a
 * disk location only when its rest looks like a path, so `foo:bar` and
 * `foo:rest` stay visible while `foo:/x` and `foo://host/share` do not.
 */
describe('a label scheme is not a disk location', () => {
  it.each([
    'urn:uuid:1234',
    'mailto:ada@example.com',
    'tel:+15550100',
    'data:text/plain;base64,SGVsbG8=',
    'about:blank',
    'tag:example.test,2026:item',
    'magnet:?xt=urn:btih:abcd',
    'news:comp.lang.ada',
    'javascript:void(0)',
    'chrome://settings',
    'view-source:https://x/y',
    'openid:profile',
    'foo:bar',
    'foo:rest',
    'https://api.example.test?tenant=urn:uuid:1234',
    'https://api.example.test/authorize?issuer=urn:example:tenant',
    'https://host/x?q=mailto:ada@example.com',
    'https://host/x#tag:example.test',
  ])('keeps a label visible: %s', (text) => {
    expect(hasHostLocalPath(text)).toBe(false)
    // The URL stays as written: no part of it is hidden.
    expect(redactForOutput(text)).toBe(text)
    expect(RedactedDetailsSchema.safeParse({ nextStep: text }).success).toBe(true)
  })

  it.each([
    'foo:/x',
    'foo:/home/ada',
    'foo:\\x',
    'urn:/x',
    'urn:C:/x',
    'foo://host/share',
    'file:///home/ada',
    'chrome:/settings',
    'tel:/x',
  ])('hides a path behind any scheme: %s', (text) => {
    expect(hasHostLocalPath(text)).toBe(true)
    expect(redactForOutput(text)).toContain('[LOCAL_PATH]')
    expect(findSensitiveMaterial(text)).toContainEqual({ kind: 'local-path', path: [] })
  })

  it('persists an issuer whose query value is a label', async () => {
    const { AuthMetadataSchema, isPersistableAuthMetadata } = await import(
      '../../src/auth/metadata.js'
    )
    const candidate = AuthMetadataSchema.parse({
      clientId: 'ocb_cli',
      expiresAt: null,
      identity: { accountId: 'default', kind: 'hosted-oauth', provider: 'ocbox' },
      issuer: 'https://api.example.test?tenant=urn:uuid:1234',
      schemaVersion: 1,
      scopes: ['source:read'],
      updatedAt: '2026-09-11T12:00:00.000Z',
    })
    expect(isPersistableAuthMetadata(candidate)).toBe(true)
  })
})

/**
 * The two shapes the reviewer's mutations must break. Each mutation is one
 * defect, and each test below pins the shape that defect lets through:
 *
 * - removing the drive/UNC fallback in `isLocalPathInBarePiece` drops a drive
 *   path written in a query or fragment piece with no `=` (`?/C:\Users\Ada`,
 *   `#/C:/Users/Ada`), which main caught;
 * - making `urlPathEnd` ignore `#` reads the fragment as part of the path, so
 *   a fragment-only disk URL (`https://host/x#file:///home/ada`) is never
 *   read as a URL and leaks.
 */
describe('the two shapes the reviewer’s mutations break', () => {
  it.each([
    { value: 'https://host/x?/C:\\Users\\Ada', leaked: 'C:\\Users\\Ada' },
    { value: 'https://host/x#/C:/Users/Ada', leaked: 'C:/Users/Ada' },
    { value: '?/C:\\Users\\Ada', leaked: 'C:\\Users\\Ada' },
    { value: '#/C:/Users/Ada', leaked: 'C:/Users/Ada' },
    { value: 'https://host/x#\\\\server\\share\\x', leaked: 'server\\share' },
  ])('hides a drive or UNC path in a bare query or fragment piece: $value', ({ value, leaked }) => {
    expect(hasHostLocalPath(value)).toBe(true)
    expect(redactForOutput(value)).not.toContain(leaked)
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it.each([
    { value: 'https://host/x#file:///home/ada', leaked: '/home/ada' },
    { value: 'https://host/x#file:///C:/Users/Ada', leaked: 'C:/Users/Ada' },
    { value: 'https://host/x#smb://host/share', leaked: 'host/share' },
    { value: '#file:///home/ada', leaked: '/home/ada' },
    { value: '#smb://host/share', leaked: 'host/share' },
  ])('hides a disk-scheme URL in a fragment: $value', ({ value, leaked }) => {
    expect(hasHostLocalPath(value)).toBe(true)
    expect(redactForOutput(value)).not.toContain(leaked)
    expect(redactForOutput(value)).toContain('[LOCAL_PATH]')
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it.each([
    { value: 'https://host/x#~/x', leaked: '~/x' },
    { value: 'https://host/x#//server/share', leaked: 'server/share' },
    { value: 'https://host/x#u=file:///home/ada', leaked: '/home/ada' },
    { value: 'https://host/x#u=s3://bucket/key', leaked: 'bucket/key' },
  ])(
    'hides a home, POSIX UNC or disk-scheme URL in a fragment value: $value',
    ({ value, leaked }) => {
      expect(hasHostLocalPath(value)).toBe(true)
      expect(redactForOutput(value)).not.toContain(leaked)
      expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    },
  )

  it('leaves a bare fragment that is only a rooted path or a label visible', () => {
    // `#/home/ada` is a bare rooted fragment, typically a single-page-app
    // route, and main kept it visible; `#/` names nothing. Neither is a place
    // on this disk on its own.
    expect(hasHostLocalPath('#/home/ada')).toBe(false)
    expect(hasHostLocalPath('#/')).toBe(false)
    expect(redactForOutput('#/home/ada')).toBe('#/home/ada')
  })
})

/**
 * Decision 3: `isLocalPathValue` and `isHostLocalToken` must agree on a hosted
 * scheme with one slash. That spelling is the drive path `s:/…` to main's
 * drive form, so it is hidden in a value exactly as it is in a token —
 * `?u=https:/home/ada` is the leak the round-6 reviewer found.
 */
describe('a hosted scheme with one slash is a drive path in both places', () => {
  it.each([
    'https:/home/ada',
    'ssh:/Users/Ada',
    'ws:/home/ada',
    'git:/x',
    'http:/home/ada',
    'wss:/~/x',
    'https:/C:/Users/Ada',
  ] as const)('hides the token and the value alike: %s', (path) => {
    const query = `https://host/x?u=${path}`
    const fragment = `https://host/x#u=${path}`
    expect(isHostLocalToken(path)).toBe(true)
    expect(hasHostLocalPath(query)).toBe(true)
    expect(hasHostLocalPath(fragment)).toBe(true)
    // The URL token holds a local span, so the whole token is hidden: the
    // span rewrite replaces the token whole (fix round 7, HOLD-1).
    expect(redactForOutput(query)).toBe('[LOCAL_PATH]')
    expect(redactForOutput(fragment)).toBe('[LOCAL_PATH]')
  })
})

/**
 * The K14 fix round's second performance guard. The shapes the re-review
 * named — a run of `/`, `:`, `\`, `.`, `http://` x n, `C://` x n and a mixed
 * run — are the ones a hostile or broken server body is most likely to be made
 * of. The scanner's cost has to grow with the length of the body and with
 * nothing else: a body sixteen times as long may cost several times as much,
 * but it may never cost a hundred times as much.
 *
 * The guard is a ratio, not a stopwatch: a loaded CI runner is slow for every
 * shape at once, so an absolute budget would fail on the machine rather than
 * on the rule. The measured times on an idle runner are in the PR body. Both
 * sizes are timed from a warm start, best of five, and the small size is
 * 64 KiB rather than 16 KiB: a 16 KiB scan of a shape the scanner skips in
 * one pass costs well under the clock's practical resolution on a fast
 * runner, and a first-cold call rounded up to the floor turned into a
 * "110x" on macOS once.
 */
describe('the scanner stays linear on the adversarial shapes', () => {
  /** A shape of `size` characters, built from the characters the rule reads. */
  const SHAPES: readonly (readonly [string, (size: number) => string])[] = [
    ['slashes', (size) => '/'.repeat(size)],
    ['colons', (size) => ':'.repeat(size)],
    ['backslashes', (size) => '\\'.repeat(size)],
    ['dots', (size) => '.'.repeat(size)],
    ['http://', (size) => 'http://'.repeat(Math.ceil(size / 7)).slice(0, size)],
    ['C://', (size) => 'C://'.repeat(Math.ceil(size / 4)).slice(0, size)],
    ['mixed', (size) => `${'a:/\\. '.repeat(Math.ceil(size / 6))}`.slice(0, size)],
    ['tilde', (size) => '~/.ssh/'.repeat(Math.ceil(size / 7)).slice(0, size)],
    // One scheme run of the body's length ending in a credential URL: the
    // shape an unbounded scheme run in a regular expression backtracks over.
    ['credential URL', (size) => `${'a'.repeat(Math.max(0, size - 19))}://user:pass@host/x`],
    // Fix round 5 reads each query and fragment value, so the shapes that
    // stress that walk are guarded too: a long query of `=`s, of `&`-separated
    // parameters, of `=`-separated nested hosted URLs (the recursion), and a
    // long fragment that never closes.
    [
      'query of equals',
      (size) => `https://host/a?${'x='.repeat(Math.ceil(size / 2)).slice(0, size)}`,
    ],
    [
      'query of parameters',
      (size) => `https://host/a?${'x&'.repeat(Math.ceil(size / 2)).slice(0, size)}`,
    ],
    [
      'nested hosted URLs',
      (size) => `https://host/a?${'u=https://b?'.repeat(Math.ceil(size / 11)).slice(0, size)}`,
    ],
    [
      'fragment of equals',
      (size) => `https://host/a#${'x='.repeat(Math.ceil(size / 2)).slice(0, size)}`,
    ],
    ['path of equals', (size) => `https://host/${'x='.repeat(Math.ceil(size / 2)).slice(0, size)}`],
    // A long run of `&`s before a single `=`: the shape a walk that rescans
    // from each parameter's start would turn quadratic.
    ['path ampersands then equals', (size) => `https://host/a${'&'.repeat(size - 13)}=/home/ada`],
    ['query amp then equals', (size) => `https://host/a?x${'&'.repeat(size - 17)}=/home/ada`],
    // The deepest nesting the rule follows, then stops.
    [
      'deep nesting',
      (size) => `https://a?u=${'https://b?u='.repeat(Math.ceil(size / 12)).slice(0, size - 14)}`,
    ],
    // Fix round 7 reads every `=` value in a parameter and every label
    // scheme's authority. Both walks are guarded on the shapes a hostile body
    // would fill with them.
    [
      'many local values',
      (size) => `https://host/x?${'a=/home/ada&'.repeat(Math.ceil(size / 12)).slice(0, size)}`,
    ],
    [
      'many label schemes',
      (size) => `https://host/x?${'u=urn://=/&'.repeat(Math.ceil(size / 11)).slice(0, size)}`,
    ],
    [
      'many path values',
      (size) => `https://host/${'a=/home/ada&'.repeat(Math.ceil(size / 12)).slice(0, size)}`,
    ],
    // Fix round 8 reads a URL token through a `\\` that opens no UNC host run
    // by stepping past one backslash, so a body made only of `\\` pairs is the
    // shape that guards it: every step advances, and no step scans back.
    [
      'double backslashes',
      (size) => `https://host/a?${'x\\\\'.repeat(Math.ceil(size / 3)).slice(0, size)}`,
    ],
  ]

  const SMALL = 65_536
  const LARGE = 1_048_576

  function elapsed(run: () => void): number {
    const start = process.hrtime.bigint()
    run()
    return Number(process.hrtime.bigint() - start) / 1e6
  }

  /** The best of five runs, so a single scheduler stall cannot decide a ratio. */
  function bestOfFive(run: () => void): number {
    let best = Number.POSITIVE_INFINITY
    for (let attempt = 0; attempt < 5; attempt += 1) best = Math.min(best, elapsed(run))
    return Math.max(best, 0.05)
  }

  it.each(SHAPES)('scans the %s shape linearly', (_label, build) => {
    const small = build(SMALL)
    const large = build(LARGE)
    // Warm the JIT and the caches before timing either size, so the first,
    // cold call is not the one the ratio is computed from.
    hasHostLocalPath(small)
    hasHostLocalPath(large)
    // Sixteen times the input may cost many times the time, but not a hundred
    // times: a super-linear rule would blow past this. Both sizes are big
    // enough to time well above the clock's resolution, so a 16 KiB call that
    // rounds to the 0.05 ms floor cannot turn a cold start into a "110x".
    const smallMs = bestOfFive(() => hasHostLocalPath(small))
    const largeMs = bestOfFive(() => hasHostLocalPath(large))
    expect(largeMs / smallMs).toBeLessThan(100)
  })

  it.each(SHAPES)('redacts the %s shape linearly', (_label, build) => {
    const small = build(SMALL)
    const large = build(LARGE)
    redactForOutput(small)
    redactForOutput(large)
    const smallMs = bestOfFive(() => redactForOutput(small))
    const largeMs = bestOfFive(() => redactForOutput(large))
    expect(largeMs / smallMs).toBeLessThan(100)
  })
})

/**
 * The K14 fix round's performance guard. A server body can be any size, and
 * `mapApiFailureToOcboxError` hands its message to `OcboxError`, whose schema
 * refines it. A scheme matcher that backtracks at every `.` or `-` made a 200 KB
 * `a.a.a…` body cost 9 s and a 1 MiB one minutes. The scanner must stay linear,
 * and the schema must refuse an over-cap string without scanning it at all.
 */
describe('classifying a large server body stays fast', () => {
  function elapsed(run: () => void): number {
    const start = process.hrtime.bigint()
    run()
    return Number(process.hrtime.bigint() - start) / 1e6
  }

  it.each([
    ['a.a.a…', (size: number) => `${'a.'.repeat(Math.ceil(size / 2))}`.slice(0, size)],
    ['a-a-a…', (size: number) => `${'a-'.repeat(Math.ceil(size / 2))}`.slice(0, size)],
    ['a/a/a…', (size: number) => `${'a/'.repeat(Math.ceil(size / 2))}`.slice(0, size)],
    ['a:a:a…', (size: number) => `${'a:'.repeat(Math.ceil(size / 2))}`.slice(0, size)],
  ])('classifies a 1 MiB %s string without going super-linear', (_label, build) => {
    const small = build(64 * 1_024)
    const large = build(1_048_576)
    expect(large).toHaveLength(1_048_576)
    // Refused before the scan: the string is far past the field cap.
    expect(hasHostLocalPath(large)).toBe(false)
    // A ratio, not a stopwatch: a loaded runner is slow for both sizes at
    // once, so the ratio fails on the rule and not on the machine. Sixteen
    // times the input may cost many times the time, but not a hundred times;
    // the old backtracking rule took ~19 s at 200 KiB, so it would blow past
    // this by orders of magnitude at 1 MiB.
    const scanSmall = Math.max(
      elapsed(() => hasHostLocalPath(small)),
      0.05,
    )
    const scanLarge = Math.max(
      elapsed(() => hasHostLocalPath(large)),
      0.05,
    )
    expect(scanLarge / scanSmall).toBeLessThan(100)
    const redactSmall = Math.max(
      elapsed(() => redactForOutput(small)),
      0.05,
    )
    const redactLarge = Math.max(
      elapsed(() => redactForOutput(large)),
      0.05,
    )
    expect(redactLarge / redactSmall).toBeLessThan(100)
  })

  it('maps a 16 MiB-class error body to a safe error without going super-linear', () => {
    const build = (size: number) => `${'a.'.repeat(Math.ceil(size / 2))}`.slice(0, size)
    const map = (body: string) =>
      elapsed(() =>
        mapApiFailureToOcboxError({
          requestId: REQUEST_ID,
          status: 503,
          serverMessage: body,
          nextStep: body,
          reason: body,
        }),
      )
    const large = build(16 * 1_024 * 1_024)
    expect(large).toHaveLength(16 * 1_024 * 1_024)
    // Same ratio rule as the shapes above: the over-cap body is refused before
    // it is scanned, so the cost must track the body and nothing else.
    expect(Math.max(map(large), 0.05) / Math.max(map(build(1_024 * 1_024)), 0.05)).toBeLessThan(100)
  })

  it('still classifies a maximum-length field in full', () => {
    // Exactly the schema cap: a host path at the end must still be found. The
    // path follows a space so it starts a token, as a real one in prose would.
    const path = ' /home/ada'
    const value = `${'x'.repeat(4_096 - path.length)}${path}`
    expect(value).toHaveLength(4_096)
    expect(hasHostLocalPath(value)).toBe(true)
  })

  it('refuses an over-cap field without scanning it', () => {
    // One character past the cap: no schema field can carry it, and the finding
    // is the refusal itself. Text with no path shape at all still counts.
    const value = 'x'.repeat(4_097)
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })
})

/**
 * The host-path scanner bounds a scheme run at 32 characters, so an over-long
 * run is read by the drive/UNC forms and is not a URL for classification. The
 * credential rule must not inherit that bound: a username and password in a
 * URL are secret whatever the scheme, so they are redacted at any length.
 */
describe('a scheme run past the bound is not a URL', () => {
  it('does not invent a drive path after an over-long scheme run', () => {
    expect(hasHostLocalPath(`${'a'.repeat(64)}://host/share`)).toBe(false)
  })

  it('keeps a 32-character scheme name working', () => {
    expect(hasHostLocalPath(`${'a'.repeat(32)}://host/share`)).toBe(true)
    expect(hasHostLocalPath('git+ssh://git@host/repo')).toBe(false)
  })
})

/**
 * The re-check's regression: the credential URL rule used to share the host
 * scanner's 32-character scheme bound, so
 * `'a'.repeat(33) + '://user:pass@host/x'` printed the username and password
 * where main redacted it. The bound stays for the host-path scanner (it is
 * what keeps the scan linear); the credential scan reads the scheme run
 * unbounded and in linear time instead.
 */
describe('a credential URL is redacted whatever the scheme length', () => {
  it.each([
    { label: 'a 33-character scheme', length: 33 },
    { label: 'a 200-character scheme', length: 200 },
  ])('redacts the userinfo of $label', ({ length }) => {
    const value = `${'a'.repeat(length)}://user:pass@host/x`
    expect(redactForOutput(value)).toBe(REDACTED_VALUE)
    expect(findSensitiveMaterial(value)).toContainEqual({ kind: 'credential-value', path: [] })
  })

  it('redacts a value holding a long-scheme credential URL, prose and all', () => {
    // `redactForOutput` replaces a string that holds credential material whole,
    // as it did on main for a 20-character scheme; the scheme's length must
    // not change that.
    const value = `See ${'a'.repeat(33)}://user:pass@host/x for the build.`
    expect(redactForOutput(value)).toBe(REDACTED_VALUE)
    expect(findSensitiveMaterial(value)).toContainEqual({ kind: 'credential-value', path: [] })
  })

  it('keeps the host-path scanner bounded at 32 characters', () => {
    // The bound is deliberate for classification: a longer run names no place
    // any client accepts and no drive path follows it. Only the credential
    // rule is unbounded.
    expect(hasHostLocalPath(`${'a'.repeat(32)}://host/share`)).toBe(true)
    expect(hasHostLocalPath(`${'a'.repeat(33)}://host/share`)).toBe(false)
  })

  it('redacts the userinfo inside an encoded stream, whatever the scheme length', () => {
    // The encoded-stream path replaces credentials in place (the decoded text
    // keeps its prose), unlike `redactForOutput` on a plain string, which
    // replaces the whole value. Both go through the same scanner.
    const decodedText = `see ${'a'.repeat(200)}://user:pass@host/x now`
    const redacted = redactForOutput({
      stdout: { encoding: 'base64', data: Buffer.from(decodedText, 'utf8').toString('base64') },
    }) as { stdout: { data: string } }
    const decoded = Buffer.from(redacted.stdout.data, 'base64').toString('utf8')
    expect(decoded).toBe(`see ${REDACTED_VALUE}host/x now`)
  })

  it('redacts a 1 MiB hostile credential body', () => {
    // The same shape the linearity guard above times at 64 KiB and 1 MiB: one
    // scheme run of the body's length ending in a credential URL. The userinfo
    // is redacted whole whatever the length of the run before it.
    const value = `${'a'.repeat(1_048_576 - 19)}://user:pass@host/x`
    expect(value).toHaveLength(1_048_576)
    expect(redactForOutput(value)).toBe(REDACTED_VALUE)
    expect(findSensitiveMaterial(value)).toContainEqual({ kind: 'credential-value', path: [] })
  })
})

/**
 * Fix round 7's shapes, pinned one by one. Each was either a leak the round-6
 * output check could not see (two local values in one URL, a value after a
 * second `=`, a label scheme with an authority, a UNC host with a space) or a
 * deliberate choice that needs a witness in the tests.
 */
describe('fix round 7: each named shape', () => {
  it.each([
    { value: 'https://host/x?a=/home/ada&b=/home/bob', leaked: '/home/bob' },
    { value: 'https://host/x?a=C:\\Users\\Ada&b=/home/bob', leaked: '/home/bob' },
    { value: 'https://host/x?path=/home/ada&next=/Users/Ada/.ssh/id_rsa', leaked: '/Users/Ada' },
    { value: 'https://host/C:/Users/Ada?b=/home/bob', leaked: '/home/bob' },
    { value: 'https://host/a/C:/Users/Ada?b=C:\\Users\\Bob&c=/home/cid', leaked: '/home/cid' },
  ])('hides every local value in a URL with two or more: $value', ({ value, leaked }) => {
    expect(hasHostLocalPath(value)).toBe(true)
    const redacted = String(redactForOutput(value))
    expect(redacted).not.toContain(leaked)
    expect(redacted).not.toContain('/home/ada')
    expect(hasHostLocalPath(redacted)).toBe(false)
  })

  it.each([
    { value: 'https://host/x?u==/home/ada', leaked: '/home/ada' },
    { value: 'https://host/x?a=x=/home/ada', leaked: '/home/ada' },
    { value: 'https://host/x?p=1&u=x=/home/bob', leaked: '/home/bob' },
    { value: '/x/p=1&u=x=/home/bob', leaked: '/home/bob' },
    { value: 'https://host/x?u=x=C:\\Users\\Ada', leaked: 'C:\\Users\\Ada' },
  ])('reads a value after every `=`, not only the first: $value', ({ value, leaked }) => {
    expect(hasHostLocalPath(value)).toBe(true)
    expect(String(redactForOutput(value))).not.toContain(leaked)
    expect(hasHostLocalPath(String(redactForOutput(value)))).toBe(false)
  })

  it.each([
    { value: 'urn://=/', leaked: '=/' },
    { value: 'mailto://=/', leaked: '=/' },
    { value: 'data://=/', leaked: '=/' },
    { value: 'URN://=/', leaked: '=/' },
    // The double-backslash host is main's UNC form; the single-backslash
    // spelling is not a UNC path on main, and stays visible here too (the
    // input `urn://\MY FILESERVER\share` is pinned as visible below).
    { value: 'urn://\\\\MY FILESERVER\\share', leaked: 'FILESERVER' },
    { value: 'urn:foo=/home/ada', leaked: '/home/ada' },
  ])('a label scheme with an authority still hides a local path: $value', ({ value, leaked }) => {
    expect(hasHostLocalPath(value)).toBe(true)
    expect(String(redactForOutput(value))).not.toContain(leaked)
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it.each([
    { value: 'https://host/\\\\MY FILESERVER\\project\\secret.txt', leaked: 'FILESERVER' },
    { value: 'https://host/x?u=\\\\MY FILESERVER\\project\\secret.txt', leaked: 'FILESERVER' },
    { value: 'https://host/x?path=/home/ada&u=\\\\MY FILESERVER\\share', leaked: 'FILESERVER' },
  ])('does not cut a UNC host at the space inside a URL token: $value', ({ value, leaked }) => {
    expect(hasHostLocalPath(value)).toBe(true)
    expect(String(redactForOutput(value))).not.toContain(leaked)
    expect(hasHostLocalPath(String(redactForOutput(value)))).toBe(false)
  })

  it('keeps `urn:` issuers and ordinary pages whole', () => {
    for (const value of [
      'https://api.example.test?tenant=urn:uuid:1234',
      'https://opencloudbox.dev/app/billing',
      'urn:uuid:1234',
      'urn://host/share',
    ]) {
      expect(hasHostLocalPath(value)).toBe(false)
      expect(redactForOutput(value)).toBe(value)
    }
  })

  it.each([
    // Main's UNC form needs the doubled backslash; none of these is a UNC
    // path on main, so none is hidden here either (HOLD-4: match main).
    'urn://\\MY FILESERVER\\share',
    'https://host/\\MY FILESERVER\\project\\secret.txt',
    'http://\\',
    'http://\\\\',
  ])('leaves a single backslash alone, as main did: %s', (value) => {
    expect(hasHostLocalPath(value)).toBe(false)
    expect(redactForOutput(value)).toBe(value)
  })

  it('pins the `//cdn.example.com/x` over-redaction', () => {
    // Main's UNC alternative read `//cdn.example.com/x` as a POSIX UNC path
    // (host `cdn.example.com`, share `x`), so output redacted it. Hiding is the
    // safe side, the owner accepted it, and this test makes the acceptance
    // explicit: the value is host-local and is hidden whole.
    const value = '//cdn.example.com/x'
    expect(hasHostLocalPath(value)).toBe(true)
    expect(redactForOutput(value)).toBe('[LOCAL_PATH]')
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
  })

  it('hides at depth 16 and follows no deeper', () => {
    // The stated contract: a nested query value is followed up to
    // MAX_NESTED_URL_DEPTH (16) levels — a value at depth 16 is hidden, one at
    // 17 is past the limit. Each level is a hosted URL whose query value is the
    // next URL, so `nest(d)` puts the leaf d levels below the outer URL.
    //
    // The leaf is `~/x`, a home path main never caught: a leaf main caught
    // (`/home/ada`, a drive or UNC path) would be hidden at any depth by the
    // flat drive/UNC scan and would never show the boundary.
    const nest = (d: number) => `https://h/x?u=${'https://a?u='.repeat(d)}~/x`
    for (const d of [1, 15, 16]) {
      expect(hasHostLocalPath(nest(d)), `depth ${d}`).toBe(true)
      expect(String(redactForOutput(nest(d))), `depth ${d}`).toBe('[LOCAL_PATH]')
    }
    for (const d of [17, 18, 20]) {
      expect(hasHostLocalPath(nest(d)), `depth ${d}`).toBe(false)
      expect(redactForOutput(nest(d)), `depth ${d}`).toBe(nest(d))
    }
  })
})

/**
 * Fix round 8's shapes, pinned one by one: the reviewer's regression (a drive
 * path written with a doubled backslash inside a URL token printed where main
 * hid it) and the owner's DECIDE-1 (a punctuation-stripped route stays
 * visible). The differential above sets the route widening aside as a
 * documented exception; this block is the witness that the exception is real,
 * narrow, and does not reach a path that only looks like a route.
 */
describe('fix round 8: the doubled-backslash leak and the route widening', () => {
  it.each([
    { value: 'https://host/x?p=C:\\\\Users', leaked: 'Users' },
    { value: 'https://host/C:\\\\Users', leaked: 'Users' },
    { value: 'https://host/x#p=C:\\\\Users', leaked: 'Users' },
    { value: 'https://host/x?u=https://o/C:\\\\Users', leaked: 'Users' },
    { value: 'https://C:\\\\Users', leaked: 'Users' },
    { value: 'https://host/x?u=https://C:\\\\Users', leaked: 'Users' },
    { value: 'https://host/x#u=wss://D:\\\\data\\x', leaked: 'data' },
  ])('hides a doubled-backslash drive path where main did: $value', ({ value, leaked }) => {
    expect(hasHostLocalPath(value)).toBe(true)
    const redacted = String(redactForOutput(value))
    expect(redacted).not.toContain(leaked)
    expect(hasHostLocalPath(redacted)).toBe(false)
    expect(findSensitiveMaterial(value)).toEqual([{ kind: 'local-path', path: [] }])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })

  it('leaves a real URL visible: a doubled backslash never starts a scheme', () => {
    for (const value of [
      'https://host/a/b',
      'https://host/a/https://b',
      'wss://gateway.example/stream',
    ]) {
      expect(hasHostLocalPath(value)).toBe(false)
      expect(redactForOutput(value)).toBe(value)
    }
  })

  it.each([
    '/v1/sizes/.',
    '/v1/sizes/)',
    '/app/billing/)',
    '/v1/sizes),',
    '/v1/sizes).',
    '/v1/sizes],',
    '/v1/sizes/,',
  ])('keeps a punctuation-stripped route visible (DECIDE-1): %s', (value) => {
    expect(hasHostLocalPath(value)).toBe(false)
    expect(redactForOutput(value)).toBe(value)
    expect(findSensitiveMaterial(value)).toEqual([])
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(true)
  })

  it.each([
    { value: '/v1/sizes.x', leaked: '/v1/sizes.x' },
    { value: '/v1/sizes./', leaked: '/v1/sizes' },
    { value: '/v1/sizes//', leaked: '/v1/sizes' },
    { value: '/v1/sizes/..', leaked: '/v1/sizes' },
    { value: '/app/elsewhere).', leaked: '/app/elsewhere' },
    { value: '/app/billing..', leaked: '/app/billing' },
  ])('still hides a route-shaped path the widening does not reach: $value', ({ value, leaked }) => {
    expect(hasHostLocalPath(value)).toBe(true)
    expect(String(redactForOutput(value))).not.toContain(leaked)
    expect(RedactedDetailsSchema.safeParse({ nextStep: value }).success).toBe(false)
  })
})
