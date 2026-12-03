import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { mapApiFailureToOcboxError } from '../../src/api/client/errors.js'
import { RedactedDetailsSchema } from '../../src/errors/index.js'
import { findSensitiveMaterial, REDACTED_VALUE, redactForOutput } from '../../src/security/index.js'
import { hasHostLocalPath } from '../../src/security/route-path.js'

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
