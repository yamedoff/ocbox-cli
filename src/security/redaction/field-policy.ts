const SECRET_FIELD_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'bearer',
  'signingkey',
  'encryptionkey',
  'webhooksecret',
  'secretkey',
  'accesskey',
])

const SECRET_FIELD_SUFFIXES: readonly string[] = [
  'apikey',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'clientsecret',
  'privatekey',
  'passphrase',
  'password',
  'secret',
  'token',
  'credential',
  'accesskey',
  'signingkey',
  'encryptionkey',
]

const PUBLIC_METADATA_FIELDS: ReadonlySet<string> = new Set([
  'secretexposuremodes',
  'secretreferenceids',
])

const OUTPUT_PAYLOAD_FIELDS: ReadonlySet<string> = new Set([
  'stdout',
  'stderr',
  'commandoutput',
  'rawoutput',
  'sourcecontent',
])

const SECRET_CONTAINER_FIELDS: ReadonlySet<string> = new Set([
  'tokens',
  'credentials',
  'secrets',
  'passwords',
  'apikeys',
])

const PROVIDER_BYOK_NAME =
  /(?:^|_)(?:API_KEY|ACCESS_KEY|SECRET_KEY|TOKEN|PASSWORD|CREDENTIALS?)(?:$|_)/i

export function canonicalFieldName(key: string): string {
  return key.replaceAll(/[^A-Za-z0-9]/g, '').toLowerCase()
}

export function isSensitiveKey(key: string): boolean {
  const canonical = canonicalFieldName(key)
  if (PUBLIC_METADATA_FIELDS.has(canonical)) return false
  if (SECRET_FIELD_NAMES.has(canonical)) return true
  return SECRET_FIELD_SUFFIXES.some((suffix) => canonical.endsWith(suffix))
}

export function isOutputPayloadKey(key: string): boolean {
  return OUTPUT_PAYLOAD_FIELDS.has(canonicalFieldName(key))
}

export function isSecretContainerKey(key: string): boolean {
  return SECRET_CONTAINER_FIELDS.has(canonicalFieldName(key))
}

export function isEncodingMetadataKey(key: string): boolean {
  return canonicalFieldName(key) === 'encoding'
}

export function isProviderCredentialEnvironmentName(name: string): boolean {
  if (PROVIDER_BYOK_NAME.test(name)) return true
  const canonical = canonicalFieldName(name)
  return (
    SECRET_FIELD_NAMES.has(canonical) ||
    SECRET_FIELD_SUFFIXES.some((suffix) => canonical.endsWith(suffix)) ||
    /(?:secret|credential|password|passphrase|token|authorization|cookie|apikey|privatekey)/.test(
      canonical,
    )
  )
}
