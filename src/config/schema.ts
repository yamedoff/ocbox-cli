import { z } from 'zod'
import {
  ArchitectureSchema,
  EgressModeSchema,
  ImageReferenceSchema,
  OperatingSystemSchema,
  ProviderRuntimeClassSchema,
  SandboxSourceSpecSchema,
  type SandboxSpec,
  SandboxSpecSchema,
  SecretReferenceIdSchema,
} from '../domain/spec.js'
import {
  findSensitiveMaterial,
  isProviderCredentialEnvironmentName,
} from '../security/redaction.js'

export const CURRENT_CONFIG_SCHEMA_VERSION = 1 as const

const PROVIDER_NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}$/
const REGION_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/
const ENVIRONMENT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const HOST_PATTERN =
  /^(?:\*\.)?(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?::\d{1,5})?$/

const AllowedHostSchema = z
  .string()
  .regex(HOST_PATTERN)
  .refine((value) => {
    const port = value.match(/:(\d{1,5})$/)?.[1]
    return port === undefined || Number(port) <= 65_535
  }, 'Allowed-host port must be in the TCP port range')

export const ProviderConfigSchema = z.strictObject({
  name: z.string().regex(PROVIDER_NAME_PATTERN),
  runtimeClass: ProviderRuntimeClassSchema.default('container'),
  region: z.string().regex(REGION_PATTERN).default('local'),
})

export const ResourceConfigSchema = z.strictObject({
  cpuMillicores: z.number().int().positive().safe().default(1000),
  memoryBytes: z.number().int().positive().safe().default(2147483648),
  diskBytes: z.number().int().positive().safe().default(10737418240),
})

const HOSTED_SECRET_REFERENCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

/**
 * A hosted secret reference id is an opaque server id, never a secret value.
 * The canonical spec carries it in the OpenCloudBox namespace so the domain
 * contract keeps accepting only non-secret locators.
 */
const ConfigSecretReferenceIdSchema = z
  .string()
  .regex(
    HOSTED_SECRET_REFERENCE_ID_PATTERN,
    'Secret reference ids must be opaque hosted ids, never secret values',
  )
  .refine(
    (id) => SecretReferenceIdSchema.safeParse(`ocbox:${id}`).success,
    'Secret reference ids must be opaque ids, never secret values',
  )

const SecretReferenceIdsConfigSchema = z
  .array(ConfigSecretReferenceIdSchema)
  .max(32)
  .default([])
  .superRefine((references, context) => {
    if (new Set(references).size !== references.length) {
      context.addIssue({
        code: 'custom',
        message: 'Secret reference ids must be unique',
      })
    }
  })

export const SandboxConfigSchema = z.strictObject({
  operatingSystem: OperatingSystemSchema,
  architecture: ArchitectureSchema,
  image: ImageReferenceSchema.default({ kind: 'template', reference: 'fake-node-24' }),
  environmentName: z.string().regex(REGION_PATTERN).default('development'),
  secretReferenceIds: SecretReferenceIdsConfigSchema,
  resources: ResourceConfigSchema.default({
    cpuMillicores: 1000,
    memoryBytes: 2147483648,
    diskBytes: 10737418240,
  }),
})

export const NetworkConfigSchema = z
  .strictObject({
    egress: EgressModeSchema,
    allowedHosts: z.array(AllowedHostSchema).max(256).default([]),
    directInbound: z.literal('blocked').default('blocked'),
    previews: z.literal('authenticated_only').default('authenticated_only'),
  })
  .superRefine((network, context) => {
    if (new Set(network.allowedHosts).size !== network.allowedHosts.length) {
      context.addIssue({
        code: 'custom',
        path: ['allowedHosts'],
        message: 'Allowed hosts must be unique',
      })
    }
    if (network.egress === 'restricted' && network.allowedHosts.length === 0) {
      context.addIssue({
        code: 'custom',
        path: ['allowedHosts'],
        message: 'Restricted egress requires at least one allowed host',
      })
    }
    if (network.egress !== 'restricted' && network.allowedHosts.length !== 0) {
      context.addIssue({
        code: 'custom',
        path: ['allowedHosts'],
        message: 'Allowed hosts are valid only for restricted egress',
      })
    }
  })

/**
 * Background work this CLI would otherwise start on its own. There is no
 * telemetry event, report or trace export to switch off — the CLI sends none —
 * so this table only governs the optional warm-session daemon. It has no say
 * over the startup version gate, which is controlled by the two environment
 * variables alone.
 */
export const PrivacyConfigSchema = z
  .strictObject({
    /**
     * False starts no warm-session daemon. Omit it to keep the default (on).
     * `DO_NOT_TRACK=1` or `OCBOX_TELEMETRY=0` in the environment turns the
     * daemon off too. This layer loses to both variables, because
     * `backgroundWorkAllowed` asks the environment first and the project file
     * only when neither variable answered.
     */
    background: z.boolean().optional(),
  })
  .optional()

const OptionalTimeoutSchema = z.number().int().positive().safe().nullable().optional()

export const LifecycleConfigSchema = z
  .strictObject({
    idleTimeoutMilliseconds: OptionalTimeoutSchema,
    maximumRuntimeMilliseconds: OptionalTimeoutSchema,
    autoStopAfterMilliseconds: OptionalTimeoutSchema,
    autoDestroyAfterMilliseconds: OptionalTimeoutSchema,
  })
  .superRefine((lifecycle, context) => {
    const autoStop = lifecycle.autoStopAfterMilliseconds ?? null
    const autoDestroy = lifecycle.autoDestroyAfterMilliseconds ?? null
    const maximumRuntime = lifecycle.maximumRuntimeMilliseconds ?? null
    if (autoDestroy !== null && autoStop !== null && autoDestroy <= autoStop) {
      context.addIssue({
        code: 'custom',
        path: ['autoDestroyAfterMilliseconds'],
        message: 'Automatic destroy must occur after automatic stop',
      })
    }
    if (autoDestroy !== null && maximumRuntime !== null && autoDestroy < maximumRuntime) {
      context.addIssue({
        code: 'custom',
        path: ['autoDestroyAfterMilliseconds'],
        message: 'Automatic destroy cannot precede maximum runtime',
      })
    }
  })

export const NonSecretEnvironmentSchema = z
  .record(
    z.string().regex(ENVIRONMENT_NAME_PATTERN),
    z
      .string()
      .max(4_096)
      .refine(
        (value) =>
          !findSensitiveMaterial(value).some(
            (finding) => finding.kind === 'credential-value' || finding.kind === 'local-path',
          ),
        'Environment values must be non-secret and cannot contain host-local paths',
      ),
  )
  .superRefine((environment, context) => {
    for (const name of Object.keys(environment)) {
      if (isProviderCredentialEnvironmentName(name)) {
        context.addIssue({
          code: 'custom',
          path: [name],
          message: 'Provider credential variables are environment-only and cannot be configured',
        })
      }
    }
  })

/** Canonical, versioned project configuration stored in `opencloudbox.toml`. */
export const ProjectConfigSchema = z.strictObject({
  schemaVersion: z.literal(CURRENT_CONFIG_SCHEMA_VERSION),
  projectId: z.string().trim().min(1).optional(),
  provider: ProviderConfigSchema,
  sandbox: SandboxConfigSchema,
  network: NetworkConfigSchema,
  lifecycle: LifecycleConfigSchema,
  privacy: PrivacyConfigSchema,
  source: SandboxSourceSpecSchema,
  env: NonSecretEnvironmentSchema.default({}),
})

export type ProjectConfig = z.infer<typeof ProjectConfigSchema>

/** Maps the canonical file shape to the T2 provider-neutral Sandbox contract. */
export function toSandboxSpec(config: ProjectConfig): SandboxSpec {
  return SandboxSpecSchema.parse({
    cpu: { millicores: config.sandbox.resources.cpuMillicores },
    memory: { bytes: config.sandbox.resources.memoryBytes },
    disk: { bytes: config.sandbox.resources.diskBytes },
    operatingSystem: config.sandbox.operatingSystem,
    architecture: config.sandbox.architecture,
    image: config.sandbox.image,
    region: config.provider.region,
    network: config.network,
    lifecycle: {
      idleTimeoutMilliseconds: config.lifecycle.idleTimeoutMilliseconds ?? null,
      maximumRuntimeMilliseconds: config.lifecycle.maximumRuntimeMilliseconds ?? null,
      autoStopAfterMilliseconds: config.lifecycle.autoStopAfterMilliseconds ?? null,
      autoDestroyAfterMilliseconds: config.lifecycle.autoDestroyAfterMilliseconds ?? null,
    },
    environment: {
      name: config.sandbox.environmentName,
      variableNames: Object.keys(config.env).sort(),
      secretReferenceIds: config.sandbox.secretReferenceIds.map((id) => `ocbox:${id}`),
    },
    source: config.source,
    providerClass: config.provider.runtimeClass,
  })
}
