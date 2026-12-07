export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

export type UnknownRecord = { [key: string]: unknown }
export type StringRecord = { [key: string]: string }

export const REDACTED_VALUE = '[REDACTED]'
export const REDACTED_LOCAL_PATH = '[LOCAL_PATH]'

export type SensitiveMaterialKind =
  | 'command-output'
  | 'credential-field'
  | 'credential-value'
  | 'local-path'
  | 'provider-byok'

export interface SensitiveMaterialFinding {
  readonly kind: SensitiveMaterialKind
  readonly path: readonly (string | number)[]
}
