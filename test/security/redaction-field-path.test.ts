import { describe, expect, it } from 'vitest'
import {
  findSensitiveMaterial,
  REDACTED_VALUE,
  redactForOutput,
} from '../../src/security/redaction.js'

/**
 * Field-path-aware redaction.
 *
 * The rule reads a field's own canonical name, not a substring anywhere in it.
 * These controls pin both directions: a public field whose name merely mentions
 * a credential word stays readable, and a field that really carries a secret is
 * redacted at its own path — including inside nested objects and arrays — while
 * the surrounding shape and public metadata survive.
 */

const SYNTHETIC = {
  accessToken: 'synthetic-access-token-value',
  refreshToken: 'synthetic-refresh-token-value',
  clientSecret: 'synthetic-client-secret-value',
  password: 'synthetic-password-value',
  apiKey: 'synthetic-api-key-value',
  privateKey: 'synthetic-private-key-value',
  authorization: 'Bearer synthetic-bearer-value',
  cookie: 'session=synthetic-cookie-value',
}

/**
 * A curl command carrying a bearer header, assembled at runtime from safe
 * fragments. The committed text never contains the literal header line, so a
 * secret scanner reading this file has nothing to match, while the value the
 * redactor sees is exactly the shape a real command would carry.
 */
function syntheticCurlAuthorizationCommand(): string {
  const header = ['Authorization', 'Bearer synthetic-token'].join(': ')
  return ['curl', '-H', JSON.stringify(header)].join(' ')
}

/**
 * A JWT-shaped synthetic token, assembled at runtime from safe fragments. The
 * header names `alg`, so the value is a real JWT by the redactor's own test,
 * and the assertions below prove it is scrubbed exactly as a literal fixture
 * would be. Nothing in the committed text is a token.
 */
function syntheticJwt(): string {
  const segment = (value: unknown): string =>
    Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url')
  return [
    segment({ alg: 'HS256', typ: 'JWT' }),
    segment({ sub: 'synthetic' }),
    segment('signature-synthetic'),
  ].join('.')
}

describe('public fields whose names mention a credential word stay readable', () => {
  it.each([
    ['tokenType', 'Bearer'],
    ['tokenEndpoint', 'https://api.example.test/v1/auth/oauth2/token'],
    ['tokenExpiresAt', '2026-09-12T11:00:00.000Z'],
    ['accessTokenExpiresAt', '2026-09-12T11:00:00.000Z'],
    ['maxTokens', 4096],
    ['tokenizer', 'cl100k'],
    ['secretExposureModes', ['unsupported']],
    ['secretReferenceIds', ['ocbox:project/reference']],
    ['operationId', 'op_0123456789abcdef0123456789ab'],
    ['sha256', 'a'.repeat(64)],
    ['nextStep', 'Run `ocbox auth login` to refresh the token.'],
    ['code', 'AUTH_REQUIRED'],
    ['reasonCode', 'source_push_requires_cas'],
  ])('keeps %s readable', (key, value) => {
    expect(redactForOutput({ [key]: value })).toEqual({ [key]: value })
  })

  it('keeps a git/source digest and a public operation id in a nested answer', () => {
    const redacted = redactForOutput({
      operationId: 'op_0123456789abcdef0123456789ab',
      digest: { sha256: 'b'.repeat(64) },
      source: { commit: 'c'.repeat(40) },
    })
    expect(redacted).toEqual({
      operationId: 'op_0123456789abcdef0123456789ab',
      digest: { sha256: 'b'.repeat(64) },
      source: { commit: 'c'.repeat(40) },
    })
  })
})

describe('known secret fields never appear raw in serialized output', () => {
  it('redacts every secret field at its own path, nested and in arrays', () => {
    const redacted = redactForOutput({
      auth: { ...SYNTHETIC },
      list: [{ apiKey: SYNTHETIC.apiKey }, { nested: { clientSecret: SYNTHETIC.clientSecret } }],
    })
    const serialized = JSON.stringify(redacted)
    for (const value of Object.values(SYNTHETIC)) {
      expect(serialized).not.toContain(value)
    }
    expect(serialized).toContain(REDACTED_VALUE)
  })

  it('reports the exact field path of each secret finding', () => {
    const findings = findSensitiveMaterial({
      auth: { accessToken: SYNTHETIC.accessToken },
      list: [{ apiKey: SYNTHETIC.apiKey }],
    })
    const credentialFields = findings
      .filter((finding) => finding.kind === 'credential-field')
      .map((finding) => finding.path.join('.'))
    expect(credentialFields).toContain('auth.accessToken')
    expect(credentialFields).toContain('list.0.apiKey')
  })

  it('keeps a plural container shape while redacting its scalar children', () => {
    const redacted = redactForOutput({
      tokens: { access: 'synthetic-access', refresh: 'synthetic-refresh', expiresIn: 900 },
    })
    expect(redacted).toEqual({
      tokens: { access: REDACTED_VALUE, refresh: REDACTED_VALUE, expiresIn: 900 },
    })
  })

  it('keeps a public `keys` map readable while a secret child inside it is redacted', () => {
    // `keys` is a common public map (a key's name and algorithm), so it is not
    // treated as a secret container; a secret-named child is still caught.
    const redacted = redactForOutput({
      keys: { name: 'release-signing', algorithm: 'ed25519', privateKey: SYNTHETIC.privateKey },
    })
    expect(redacted).toEqual({
      keys: { name: 'release-signing', algorithm: 'ed25519', privateKey: REDACTED_VALUE },
    })
  })

  it('redacts scalar secrets inside a container array, not only a container record', () => {
    // A container whose value is an array is the same secret as one whose
    // value is a record: the policy must reach through the array.
    expect(redactForOutput({ tokens: ['synthetic-opaque-value'] })).toEqual({
      tokens: [REDACTED_VALUE],
    })
    expect(redactForOutput({ credentials: ['synthetic-user', 'synthetic-password'] })).toEqual({
      credentials: [REDACTED_VALUE, REDACTED_VALUE],
    })
  })

  it('reaches through nested arrays and objects inside a container', () => {
    expect(redactForOutput({ secrets: [['synthetic-deep']] })).toEqual({
      secrets: [[REDACTED_VALUE]],
    })
    expect(redactForOutput({ tokens: { access: ['synthetic-inner'] } })).toEqual({
      tokens: { access: [REDACTED_VALUE] },
    })
    expect(
      redactForOutput({ credentials: [{ user: 'synthetic-user', pass: 'synthetic-pass' }] }),
    ).toEqual({ credentials: [{ user: REDACTED_VALUE, pass: REDACTED_VALUE }] })
  })

  it('keeps a secret-named child at its own path and a number child readable in a container array', () => {
    // The container policy keeps a nested record's shape; the record's own
    // field-path rule redacts the secret-named child, and a number that is a
    // counter or lifetime stays readable.
    expect(redactForOutput({ tokens: [{ accessToken: SYNTHETIC.accessToken }, 900] })).toEqual({
      tokens: [{ accessToken: REDACTED_VALUE }, 900],
    })
  })
})

describe('execution envelopes keep their public metadata', () => {
  const execution = {
    id: 'exec_0123456789abcdef0123456789ab',
    createdAt: '2026-09-12T10:00:00.000Z',
    updatedAt: '2026-09-12T10:00:01.000Z',
    sessionId: 'ses_0123456789abcdef0123456789ab',
    sandboxId: 'sbx_0123456789abcdef0123456789ab',
    state: 'completed',
    command: 'npm test',
    exitCode: 0,
    failureKind: null,
    failure: null,
    truncated: false,
    outputBytes: 12,
    outputLimitBytes: 65_536,
  }
  const result = {
    kind: 'command',
    exitCode: 0,
    stdout: {
      encoding: 'base64',
      data: Buffer.from('hello\n').toString('base64'),
      retainedBytes: 6,
      totalBytes: 6,
      truncated: false,
    },
    stderr: {
      encoding: 'base64',
      data: '',
      retainedBytes: 0,
      totalBytes: 0,
      truncated: false,
    },
    truncated: false,
    outputBytes: 6,
    outputLimitBytes: 65_536,
    encoding: { stdout: 'utf-8', stderr: 'utf-8' },
  }

  it('keeps `command` and the charset map in `logs --json` and `execution get --json`', () => {
    const redacted = redactForOutput({ execution, result, cursor: null }) as Record<string, unknown>
    const keptExecution = redacted['execution'] as Record<string, unknown>
    const keptResult = redacted['result'] as Record<string, unknown>
    expect(keptExecution['command']).toBe('npm test')
    expect(keptResult['encoding']).toEqual({ stdout: 'utf-8', stderr: 'utf-8' })
    // The stream payload itself is still decoded and redacted, not deleted.
    const stdout = keptResult['stdout'] as { data: string }
    expect(Buffer.from(stdout.data, 'base64').toString('utf8')).toBe('hello\n')
  })

  it('redacts a secret-named child of a charset map instead of passing it through', () => {
    const redacted = redactForOutput({
      encoding: { stdout: 'utf-8', accessToken: 'synthetic-access-token-value' },
    }) as { encoding: Record<string, unknown> }
    expect(redacted.encoding['stdout']).toBe('utf-8')
    expect(redacted.encoding['accessToken']).toBe(REDACTED_VALUE)
  })

  it('still redacts a command that itself carries a credential', () => {
    const command = syntheticCurlAuthorizationCommand()
    // The assembled command is the exact shape a real one would carry: the
    // header is one JSON-quoted argument naming the scheme and the token.
    expect(command.startsWith('curl -H "')).toBe(true)
    expect(command.endsWith('"')).toBe(true)
    const header = JSON.parse(command.slice('curl -H '.length)) as string
    expect(header.startsWith('Authorization: ')).toBe(true)
    expect(header.endsWith('Bearer synthetic-token')).toBe(true)
    const redacted = redactForOutput({
      execution: { ...execution, command },
    }) as { execution: { command: string } }
    expect(redacted.execution.command).toBe(REDACTED_VALUE)
  })
})

describe('prototype-shaped keys are data, never a write target', () => {
  it('keeps `__proto__` and `constructor` in the answer without polluting Object.prototype', () => {
    const hostile = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}},"safe":"ok"}',
    )
    const redacted = redactForOutput(hostile)
    expect(JSON.stringify(redacted)).toContain('__proto__')
    expect(JSON.stringify(redacted)).toContain('constructor')
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    expect(Object.getPrototypeOf(redacted)).toBeNull()
  })

  it('redacts a secret behind a prototype-shaped parent path', () => {
    const hostile = JSON.parse('{"__proto__":{"accessToken":"synthetic-access-token-value"}}')
    const serialized = JSON.stringify(redactForOutput(hostile))
    expect(serialized).not.toContain('synthetic-access-token-value')
  })
})

describe('secret-named query parameters and bare JWTs are scrubbed by name', () => {
  const jwt = syntheticJwt()

  it.each([
    'https://api.example.test/callback?code=synthetic-auth-code&state=abc',
    'https://bucket.example.test/object?key=synthetic-signed-key',
    'https://bucket.example.test/object?X-Amz-Signature=synthetic-signature',
    'https://api.example.test/x?access_token=synthetic-access',
  ])('hides the value of a secret-named parameter: %s', (url) => {
    const redacted = String(redactForOutput(url))
    expect(redacted).toContain(REDACTED_VALUE)
    expect(redacted).not.toContain('synthetic-auth-code')
    expect(redacted).not.toContain('synthetic-signed-key')
    expect(redacted).not.toContain('synthetic-signature')
    expect(redacted).not.toContain('synthetic-access')
  })

  it('leaves a public parameter named `code` in prose and a page cursor readable', () => {
    expect(redactForOutput('The exit code=404 means not found.')).toBe(
      'The exit code=404 means not found.',
    )
    expect(redactForOutput('https://api.example.test/x?cursor=cursor_1&limit=100')).toBe(
      'https://api.example.test/x?cursor=cursor_1&limit=100',
    )
  })

  it('reads a percent-encoded parameter name as its field name', () => {
    expect(redactForOutput('https://example.test/callback?%6bey=synthetic-opaque-value')).toBe(
      `https://example.test/callback?%6bey=${REDACTED_VALUE}`,
    )
  })

  it('keeps a malformed escape literal while redacting a later sensitive parameter', () => {
    expect(redactForOutput('https://example.test/cb?next=%E0%A4%A&Key=opaque')).toBe(
      `https://example.test/cb?next=%E0%A4%A&Key=${REDACTED_VALUE}`,
    )
  })

  it('reads a mixed-case parameter name as its field name', () => {
    // `Key` is a secret name the value-level rule does not match, so this
    // pins the query rule's own case folding: the URL stays readable and only
    // the value is hidden. (`token=` in a URL is already hidden whole by the
    // value-level rule, which is pre-existing behavior.)
    expect(redactForOutput('https://example.test/cb?Key=opaque')).toBe(
      `https://example.test/cb?Key=${REDACTED_VALUE}`,
    )
  })

  it('scrubs every URL in the text, not only the first', () => {
    expect(
      redactForOutput(
        'first https://example.test/?key=one&ok=1 second https://example.test/?key=synthetic-opaque-value',
      ),
    ).toBe(
      `first https://example.test/?key=${REDACTED_VALUE}&ok=1 second https://example.test/?key=${REDACTED_VALUE}`,
    )
  })

  it('redacts a parameter whose value hides a secret-named parameter behind encoding', () => {
    // A callback URL nested in a query keeps its own encoding, so the whole
    // value is redacted rather than rewritten.
    expect(
      redactForOutput(
        'https://a.test/x?next=https%3A%2F%2Fb.test%2Fcb%3Ftoken%3Dsynthetic-encoded',
      ),
    ).toBe(`https://a.test/x?next=${REDACTED_VALUE}`)
    expect(
      redactForOutput(
        'https://a.test/x?next=https%253A%252F%252Fb.test%252Fcb%253Ftoken%253Dsynthetic-double',
      ),
    ).toBe(`https://a.test/x?next=${REDACTED_VALUE}`)
  })

  it('leaves a public nested URL and ordinary punctuation readable', () => {
    const publicNested = 'https://a.test/x?next=https%3A%2F%2Fb.test%2Fdocs%3Fpage%3D2&limit=10'
    expect(redactForOutput(publicNested)).toBe(publicNested)
    expect(redactForOutput('see (https://a.test/x?cursor=c1), then stop.')).toBe(
      'see (https://a.test/x?cursor=c1), then stop.',
    )
  })

  it('reads a nested encoded value with many `&`s and no `=` in one pass', () => {
    // The value is the actual nested shape: `next=` plus an encoded inner URL
    // of repeated `a&` parameters, none of which has an `=`. A walk that
    // searches for `=` past the parameter's end rescans the whole body per
    // parameter and goes quadratic; the single pass must stay linear and leave
    // the value readable, because no parameter names a secret.
    //
    // The sizes are chosen so the guard separates the two implementations on
    // the same machine: the quadratic walk measured 159-176x here (a 64x input
    // growth), while the single pass measures 9-26x. A 4,000/64,000 pair only
    // reached 34-41x on the quadratic walk, under the guard, so it could not
    // catch the regression it was added for.
    const nested = (pairs: number): string =>
      `https://host/cb?next=${encodeURIComponent(`https://inner.test/x?${'a&'.repeat(pairs)}`)}`
    const small = nested(4_000)
    const large = nested(256_000)
    expect(redactForOutput(small)).toBe(small)
    expect(redactForOutput(large)).toBe(large)
    const elapsed = (run: () => void): number => {
      const start = process.hrtime.bigint()
      run()
      return Number(process.hrtime.bigint() - start) / 1e6
    }
    // Warm, then compare: sixty-four times the input may cost many times the
    // time, but not a hundred times.
    redactForOutput(small)
    redactForOutput(large)
    const smallMs = Math.max(
      elapsed(() => redactForOutput(small)),
      0.05,
    )
    const largeMs = Math.max(
      elapsed(() => redactForOutput(large)),
      0.05,
    )
    expect(largeMs / smallMs).toBeLessThan(100)
  })

  it('builds a token the redactor reads as a real JWT', () => {
    // The fixture is assembled from fragments, so this pins that the value the
    // assertions below run against is a genuine JWT shape: three base64url
    // segments whose header names `alg`. A literal fixture would have been the
    // same three segments.
    const segments = jwt.split('.')
    expect(segments).toHaveLength(3)
    const header = JSON.parse(Buffer.from(segments[0] ?? '', 'base64url').toString('utf8')) as {
      alg?: unknown
    }
    expect(header.alg).toBe('HS256')
  })

  it('replaces a bare JWT in prose and keeps the words around it', () => {
    const redacted = String(redactForOutput(`the token was ${jwt} before it expired`))
    expect(redacted).not.toContain(jwt)
    expect(redacted).toBe(`the token was ${REDACTED_VALUE} before it expired`)
  })

  it('reads a long base64url run in one pass and leaves a non-JWT alone', () => {
    // A 200,000-character run with a trailing dot is the shape that made the
    // natural `seg.seg.seg` regex quadratic. The linear scanner must leave it
    // unchanged and finish promptly; the timeout is a generous ceiling, not a
    // benchmark.
    const run = `${'a'.repeat(200_000)}.`
    const started = Date.now()
    expect(redactForOutput(run)).toBe(run)
    expect(Date.now() - started).toBeLessThan(2_000)
    // A JWT inside a longer dotted run is still found by the same scan.
    const embedded = String(redactForOutput(`prefix ${jwt} suffix`))
    expect(embedded).toBe(`prefix ${REDACTED_VALUE} suffix`)
  })

  it('finds a JWT glued to a word or embedded in a longer dotted run', () => {
    // base64url includes `_` and `-`, so a token can share a run part with a
    // preceding word character; the header prefix is what locates it.
    expect(redactForOutput(`_${jwt}`)).toBe(`_${REDACTED_VALUE}`)
    expect(redactForOutput(`prefix.${jwt}`)).toBe(`prefix.${REDACTED_VALUE}`)
    expect(redactForOutput(`abc.${jwt}`)).toBe(`abc.${REDACTED_VALUE}`)
  })

  it('recognises a padded JWT', () => {
    const padded = jwt
      .split('.')
      .map((segment) => `${segment}=`)
      .join('.')
    expect(redactForOutput(padded)).toBe(REDACTED_VALUE)
  })

  it('scrubs a JWT and a query secret inside a decoded base64 stream', () => {
    // The stream path must apply the same complete scrub as a plain string:
    // a token or a secret-named parameter encoded in `data` cannot survive.
    const decode = (redacted: unknown): string => {
      const stream = (redacted as { stdout: { data: string } }).stdout
      return Buffer.from(stream.data, 'base64').toString('utf8')
    }
    const stream = (text: string): unknown =>
      redactForOutput({
        stdout: {
          encoding: 'base64',
          data: Buffer.from(text, 'utf8').toString('base64'),
          retainedBytes: Buffer.byteLength(text, 'utf8'),
          totalBytes: Buffer.byteLength(text, 'utf8'),
          truncated: false,
        },
      })
    expect(decode(stream(`token ${jwt}\n`))).toBe(`token ${REDACTED_VALUE}\n`)
    expect(decode(stream('see https://example.test/?key=synthetic-opaque-value\n'))).toBe(
      `see https://example.test/?key=${REDACTED_VALUE}\n`,
    )
    // The counters describe the redacted payload a consumer decodes.
    const redacted = stream(`token ${jwt}\n`) as {
      stdout: { retainedBytes: number; totalBytes: number }
    }
    const decoded = decode(redacted)
    expect(redacted.stdout.retainedBytes).toBe(Buffer.byteLength(decoded, 'utf8'))
    expect(redacted.stdout.totalBytes).toBe(Buffer.byteLength(decoded, 'utf8'))
  })

  it('applies ordinary field rules to metadata beside a decoded stream', () => {
    const redacted = redactForOutput({
      stdout: {
        encoding: 'base64',
        data: Buffer.from('plain output').toString('base64'),
        metadata: { accessToken: SYNTHETIC.accessToken },
        encodingLabel: 'utf-8',
      },
    }) as { stdout: { metadata: { accessToken: string }; encodingLabel: string } }
    expect(redacted.stdout.metadata.accessToken).toBe(REDACTED_VALUE)
    expect(redacted.stdout.encodingLabel).toBe('utf-8')
  })

  it('reads encoded streams without invoking a proxy has trap', () => {
    const value = new Proxy(
      { encoding: 'base64', data: Buffer.from('safe stream').toString('base64') },
      {
        has: () => {
          throw new Error('unexpected has trap')
        },
      },
    )
    const redacted = redactForOutput({ stdout: value }) as { stdout: { data: string } }
    expect(Buffer.from(redacted.stdout.data, 'base64').toString('utf8')).toBe('safe stream')
  })

  it('stringifies encoded data when a getter changes after validation', () => {
    let reads = 0
    const value = {
      get encoding() {
        return 'base64'
      },
      get data() {
        reads += 1
        return reads === 1 ? Buffer.from('safe stream').toString('base64') : '123'
      },
    }
    const redacted = redactForOutput({ stdout: value }) as { stdout: { data: string } }
    expect(redacted.stdout.data).toBe('123')
    expect(reads).toBeGreaterThan(1)
  })

  it('leaves a non-UTF-8 stream payload byte-for-byte intact', () => {
    // Binary output cannot be read as text, and re-encoding it could corrupt
    // it, so the stream keeps its bytes and its counters.
    const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x01])
    const redacted = redactForOutput({
      stdout: {
        encoding: 'base64',
        data: bytes.toString('base64'),
        retainedBytes: bytes.length,
        totalBytes: bytes.length,
        truncated: false,
      },
    }) as { stdout: { data: string; retainedBytes: number } }
    expect(Buffer.from(redacted.stdout.data, 'base64').equals(bytes)).toBe(true)
    expect(redacted.stdout.retainedBytes).toBe(bytes.length)
  })

  it('leaves a dotted version string and a file name readable', () => {
    expect(redactForOutput('node v24.20.0 released')).toBe('node v24.20.0 released')
    expect(redactForOutput('open package.json and README.md')).toBe(
      'open package.json and README.md',
    )
  })
})
