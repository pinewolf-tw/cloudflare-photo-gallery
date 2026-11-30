import manifestJson from '../policy/preview-v1.json' with { type: 'json' }
import productionManifestJson from '../policy/production-v1.pending.json' with { type: 'json' }

import type { GalleryRateLimitPolicy } from './rateLimitState.ts'
import type { GalleryRateLimitAction } from './protocol.ts'

const ACTIONS = Object.freeze([
  'create-draft',
  'upload-attempt',
  'finalize-attempt',
] as const satisfies readonly GalleryRateLimitAction[])

interface ManifestWindow {
  readonly windowSeconds: number
  readonly quota: number
}

interface ManifestActionPolicy {
  readonly short: ManifestWindow
  readonly long: ManifestWindow
}

interface GalleryRateLimitDraftManifest {
  readonly version: string
  readonly actions: Readonly<Record<GalleryRateLimitAction, ManifestActionPolicy>>
}

export const GALLERY_RATE_LIMIT_PRODUCTION_ARTIFACT = Object.freeze({
  workerName: 'replace-gallery-rate-limit',
  policyId: 'gallery-simple-v1-production-rate-limit',
  version: 'production-v1',
  environment: 'production',
  manifestDigest: '6af5ed3ec8bed6be17448cad2a2ebe5d4839f3e63d6cbb7f6d99381da7edefa1',
} as const)

const PREVIEW_IDENTITY = Object.freeze({
  policyId: 'gallery-simple-v1-preview-rate-limit',
  version: 'preview-v1',
  environment: 'preview',
  status: 'APPROVED',
} as const)

const PRODUCTION_IDENTITY = Object.freeze({
  policyId: GALLERY_RATE_LIMIT_PRODUCTION_ARTIFACT.policyId,
  version: GALLERY_RATE_LIMIT_PRODUCTION_ARTIFACT.version,
  environment: GALLERY_RATE_LIMIT_PRODUCTION_ARTIFACT.environment,
  status: 'APPROVED',
} as const)

export const GALLERY_RATE_LIMIT_MANIFEST = loadGalleryRateLimitManifest(manifestJson, PREVIEW_IDENTITY)
export const GALLERY_RATE_LIMIT_PRODUCTION_MANIFEST = loadGalleryRateLimitManifest(
  productionManifestJson,
  PRODUCTION_IDENTITY,
)

export const GALLERY_RATE_LIMIT_RUNTIME_POLICIES: Readonly<
  Record<GalleryRateLimitAction, Readonly<GalleryRateLimitPolicy>>
> = Object.freeze(Object.fromEntries(ACTIONS.map((action) => {
  const policy = GALLERY_RATE_LIMIT_MANIFEST.actions[action]
  return [action, Object.freeze({
    version: GALLERY_RATE_LIMIT_MANIFEST.version,
    shortWindowSeconds: policy.short.windowSeconds,
    shortQuota: policy.short.quota,
    longWindowSeconds: policy.long.windowSeconds,
    longQuota: policy.long.quota,
  })]
})) as Record<GalleryRateLimitAction, Readonly<GalleryRateLimitPolicy>>)

export const GALLERY_RATE_LIMIT_PRODUCTION_RUNTIME_POLICIES = runtimePolicies(
  GALLERY_RATE_LIMIT_PRODUCTION_MANIFEST,
)

export async function verifyGalleryRateLimitManifestIntegrity(
  value: unknown,
  expectedDigest: string,
): Promise<boolean> {
  try {
    if (!isRecord(value) || !isRecord(value.integrity)
      || value.integrity.algorithm !== 'SHA-256'
      || value.integrity.canonicalization !== 'gallery-canonical-json-v1'
      || value.integrity.digest !== expectedDigest
      || !/^[0-9a-f]{64}$/u.test(expectedDigest)) return false
    const input = structuredClone(value)
    if (!isRecord(input.integrity)) return false
    delete input.integrity.digest
    const bytes = new TextEncoder().encode(canonicalizeGalleryRateLimitJson(input))
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    const actual = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
    return actual === expectedDigest
  } catch {
    return false
  }
}

export async function isProductionRateLimitActivationAllowed(
  environment: unknown,
  programApprovalStatus: string,
  manifest: unknown = productionManifestJson,
): Promise<boolean> {
  if (environment !== GALLERY_RATE_LIMIT_PRODUCTION_ARTIFACT.environment
    || programApprovalStatus !== 'APPROVED_PRODUCTION_POLICY_V1') return false
  try {
    loadGalleryRateLimitManifest(manifest, {
      policyId: GALLERY_RATE_LIMIT_PRODUCTION_ARTIFACT.policyId,
      version: GALLERY_RATE_LIMIT_PRODUCTION_ARTIFACT.version,
      environment: GALLERY_RATE_LIMIT_PRODUCTION_ARTIFACT.environment,
      status: 'APPROVED',
    })
  } catch {
    return false
  }
  return verifyGalleryRateLimitManifestIntegrity(
    manifest,
    GALLERY_RATE_LIMIT_PRODUCTION_ARTIFACT.manifestDigest,
  )
}

export function loadGalleryRateLimitDraftManifest(value: unknown): GalleryRateLimitDraftManifest {
  return loadGalleryRateLimitManifest(value, PREVIEW_IDENTITY)
}

function loadGalleryRateLimitManifest(
  value: unknown,
  identity: Readonly<{
    policyId: string
    version: string
    environment: 'preview' | 'production'
    status: 'APPROVED' | 'PENDING_APPROVAL'
  }>,
): GalleryRateLimitDraftManifest {
  exactRecord(value, [
    'schemaVersion', 'policyId', 'version', 'environment', 'status',
    'counting', 'actions', 'integrity',
  ], 'manifest')
  exact(value.schemaVersion, 1, 'schemaVersion')
  exact(value.policyId, identity.policyId, 'policyId')
  const version = value.version
  exact(version, identity.version, 'version')
  exact(value.environment, identity.environment, 'environment')
  exact(value.status, identity.status, 'status')

  exactRecord(value.counting, [
    'unit', 'reservationReplay', 'newHttpRequest', 'businessIdempotency',
    'automaticRetry', 'failureMode',
  ], 'counting')
  exact(value.counting.unit, 'HTTP_REQUEST_ATTEMPT', 'counting.unit')
  exact(value.counting.reservationReplay, 'SAME_RESERVATION_ID_NO_ADDITIONAL_DEBIT', 'counting.reservationReplay')
  exact(value.counting.newHttpRequest, 'MAY_DEBIT_AGAIN', 'counting.newHttpRequest')
  exact(value.counting.businessIdempotency, 'SEPARATE_FROM_RATE_LIMIT_RESERVATION', 'counting.businessIdempotency')
  exact(value.counting.automaticRetry, false, 'counting.automaticRetry')
  exact(value.counting.failureMode, 'FAIL_CLOSED', 'counting.failureMode')

  const manifestActions = value.actions
  exactRecord(manifestActions, ACTIONS, 'actions')
  const actions = Object.fromEntries(ACTIONS.map((action) => {
    const policy = manifestActions[action]
    exactRecord(policy, ['short', 'long'], `actions.${action}`)
    return [action, Object.freeze({
      short: loadWindow(policy.short, `actions.${action}.short`),
      long: loadWindow(policy.long, `actions.${action}.long`),
    })]
  })) as Record<GalleryRateLimitAction, ManifestActionPolicy>

  exactRecord(value.integrity, ['algorithm', 'canonicalization', 'digest'], 'integrity')
  exact(value.integrity.algorithm, 'SHA-256', 'integrity.algorithm')
  exact(value.integrity.canonicalization, 'gallery-canonical-json-v1', 'integrity.canonicalization')
  if (typeof value.integrity.digest !== 'string' || !/^[0-9a-f]{64}$/u.test(value.integrity.digest)) {
    throw new TypeError('Invalid Gallery rate limit manifest integrity.digest.')
  }

  return Object.freeze({ version: version as string, actions: Object.freeze(actions) })
}

function runtimePolicies(
  manifest: GalleryRateLimitDraftManifest,
): Readonly<Record<GalleryRateLimitAction, Readonly<GalleryRateLimitPolicy>>> {
  return Object.freeze(Object.fromEntries(ACTIONS.map((action) => {
    const policy = manifest.actions[action]
    return [action, Object.freeze({
      version: manifest.version,
      shortWindowSeconds: policy.short.windowSeconds,
      shortQuota: policy.short.quota,
      longWindowSeconds: policy.long.windowSeconds,
      longQuota: policy.long.quota,
    })]
  })) as Record<GalleryRateLimitAction, Readonly<GalleryRateLimitPolicy>>)
}

function loadWindow(value: unknown, label: string): ManifestWindow {
  exactRecord(value, ['windowSeconds', 'quota'], label)
  if (!Number.isSafeInteger(value.windowSeconds) || (value.windowSeconds as number) <= 0
    || !Number.isSafeInteger(value.quota) || (value.quota as number) <= 0) {
    throw new TypeError(`Invalid Gallery rate limit manifest ${label}.`)
  }
  return Object.freeze({
    windowSeconds: value.windowSeconds as number,
    quota: value.quota as number,
  })
}

function exactRecord(
  value: unknown,
  expectedKeys: readonly string[],
  label: string,
): asserts value is Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`Invalid Gallery rate limit manifest ${label}.`)
  const actual = Object.keys(value).sort()
  const expected = [...expectedKeys].sort()
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new TypeError(`Invalid Gallery rate limit manifest ${label} fields.`)
  }
}

function exact(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) throw new TypeError(`Invalid Gallery rate limit manifest ${label}.`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function canonicalizeGalleryRateLimitJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError('Canonical JSON only accepts safe integers.')
    return String(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalizeGalleryRateLimitJson).join(',')}]`
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalizeGalleryRateLimitJson(value[key])}`).join(',')}}`
  }
  throw new TypeError('Canonical JSON contains an unsupported value.')
}
