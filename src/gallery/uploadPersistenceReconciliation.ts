export const GALLERY_UPLOAD_PERSISTENCE_POLICY_STATUS =
  'LOCAL_ONLY_STRUCTURAL_POLICY_NOT_AUTHORITATIVE_EVIDENCE' as const

export const GALLERY_UPLOAD_PERSISTENCE_OUTCOMES = [
  'CONFIRMED_COMMITTED',
  'CONFIRMED_NOT_COMMITTED',
  'OUTCOME_UNKNOWN',
  'DATA_INTEGRITY_FAILURE',
] as const

export type GalleryUploadPersistenceOutcomeKind =
  (typeof GALLERY_UPLOAD_PERSISTENCE_OUTCOMES)[number]

export interface GalleryUploadPersistenceDecision {
  readonly kind: GalleryUploadPersistenceOutcomeKind
  readonly cleanupAllowed: false
  readonly safeRetry: 'FORBIDDEN'
}

export interface GalleryUploadExpectedIdentity {
  readonly photoId: string
  readonly submissionId: string
  readonly uploadIdempotencyKey: string
  readonly originalObjectKey: string
  readonly originalSha256: string
  readonly originalMimeType: 'image/jpeg' | 'image/png' | 'image/webp'
  readonly originalBytes: number
  readonly mutationId: string
}

export interface GalleryUploadCommittedPhotoEvidence extends GalleryUploadExpectedIdentity {
  readonly lastMutationId: string
}

export interface GalleryUploadCommittedAuditEvidence {
  readonly auditId: string
  readonly action: 'photo.uploaded'
  readonly submissionId: string
  readonly photoId: string
  readonly idempotencyKey: string
}

export type GalleryUploadPersistenceObservation =
  | {
    readonly kind: 'COMMITTED_EVIDENCE'
    readonly expected: GalleryUploadExpectedIdentity
    readonly photo: GalleryUploadCommittedPhotoEvidence
    readonly audit: GalleryUploadCommittedAuditEvidence
  }
  | { readonly kind: 'ZERO_ROWS' }
  | { readonly kind: 'READ_EXCEPTION' }
  | { readonly kind: 'WRITE_EXCEPTION' }
  | { readonly kind: 'COMMIT_THEN_THROW' }
  | { readonly kind: 'TIMEOUT' }
  | { readonly kind: 'MALFORMED_EVIDENCE' }

const UUID_V4 = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const PHOTO_ID = new RegExp(`^photo_${UUID_V4}$`, 'u')
const SUBMISSION_ID = new RegExp(`^submission_${UUID_V4}$`, 'u')
const MUTATION_ID = new RegExp(`^mutation_${UUID_V4}$`, 'u')
const AUDIT_ID = new RegExp(`^audit_${UUID_V4}$`, 'u')
const ORIGINAL_KEY = new RegExp(
  `^originals/(submission_${UUID_V4})/(photo_${UUID_V4})/(object_${UUID_V4})$`,
  'u',
)
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{16,128}$/u
const SHA256 = /^[0-9a-f]{64}$/u
const MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])
const MAX_ORIGINAL_BYTES = 10 * 1024 * 1024

const OBSERVATION_KINDS = new Set([
  'COMMITTED_EVIDENCE', 'ZERO_ROWS', 'READ_EXCEPTION', 'WRITE_EXCEPTION',
  'COMMIT_THEN_THROW', 'TIMEOUT', 'MALFORMED_EVIDENCE',
])
const IDENTITY_FIELDS = [
  'photoId', 'submissionId', 'uploadIdempotencyKey', 'originalObjectKey',
  'originalSha256', 'originalMimeType', 'originalBytes', 'mutationId',
] as const
const PHOTO_FIELDS = [...IDENTITY_FIELDS, 'lastMutationId'] as const
const AUDIT_FIELDS = [
  'auditId', 'action', 'submissionId', 'photoId', 'idempotencyKey',
] as const

const DECISIONS = Object.freeze({
  CONFIRMED_COMMITTED: decision('CONFIRMED_COMMITTED'),
  OUTCOME_UNKNOWN: decision('OUTCOME_UNKNOWN'),
  DATA_INTEGRITY_FAILURE: decision('DATA_INTEGRITY_FAILURE'),
})

export function reconcileGalleryUploadPersistence(
  value: unknown,
): GalleryUploadPersistenceDecision {
  const observation = snapshotRecord(value, ['kind', 'expected', 'photo', 'audit'], true, false)
  const kind = observation.kind
  if (typeof kind !== 'string' || !OBSERVATION_KINDS.has(kind)) fail()

  if (kind === 'COMMITTED_EVIDENCE') {
    assertExactKeys(observation, ['kind', 'expected', 'photo', 'audit'])
    const expected = parseIdentity(observation.expected)
    const photo = parsePhotoEvidence(observation.photo)
    const audit = parseAuditEvidence(observation.audit)
    assertStructuredCloneable(value)
    return identitiesMatch(expected, photo, audit)
      ? DECISIONS.CONFIRMED_COMMITTED
      : DECISIONS.DATA_INTEGRITY_FAILURE
  }

  assertExactKeys(observation, ['kind'])
  assertStructuredCloneable(value)
  return kind === 'MALFORMED_EVIDENCE'
    ? DECISIONS.DATA_INTEGRITY_FAILURE
    : DECISIONS.OUTCOME_UNKNOWN
}

function parseIdentity(value: unknown): GalleryUploadExpectedIdentity {
  const identity = snapshotRecord(value, IDENTITY_FIELDS)
  assertUploadIdentity(identity)
  return Object.freeze({
    photoId: identity.photoId as string,
    submissionId: identity.submissionId as string,
    uploadIdempotencyKey: identity.uploadIdempotencyKey as string,
    originalObjectKey: identity.originalObjectKey as string,
    originalSha256: identity.originalSha256 as string,
    originalMimeType: identity.originalMimeType as GalleryUploadExpectedIdentity['originalMimeType'],
    originalBytes: identity.originalBytes as number,
    mutationId: identity.mutationId as string,
  })
}

function parsePhotoEvidence(value: unknown): GalleryUploadCommittedPhotoEvidence {
  const photo = snapshotRecord(value, PHOTO_FIELDS)
  assertUploadIdentity(photo)
  if (typeof photo.lastMutationId !== 'string' || !MUTATION_ID.test(photo.lastMutationId)) fail()
  return Object.freeze({
    ...parseIdentity(project(photo, IDENTITY_FIELDS)),
    lastMutationId: photo.lastMutationId,
  })
}

function parseAuditEvidence(value: unknown): GalleryUploadCommittedAuditEvidence {
  const audit = snapshotRecord(value, AUDIT_FIELDS)
  if (typeof audit.auditId !== 'string' || !AUDIT_ID.test(audit.auditId)
    || audit.action !== 'photo.uploaded'
    || typeof audit.submissionId !== 'string' || !SUBMISSION_ID.test(audit.submissionId)
    || typeof audit.photoId !== 'string' || !PHOTO_ID.test(audit.photoId)
    || typeof audit.idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(audit.idempotencyKey)) fail()
  return Object.freeze({
    auditId: audit.auditId,
    action: audit.action,
    submissionId: audit.submissionId,
    photoId: audit.photoId,
    idempotencyKey: audit.idempotencyKey,
  }) as GalleryUploadCommittedAuditEvidence
}

function assertUploadIdentity(identity: Readonly<Record<string, unknown>>): void {
  if (typeof identity.photoId !== 'string' || !PHOTO_ID.test(identity.photoId)
    || typeof identity.submissionId !== 'string' || !SUBMISSION_ID.test(identity.submissionId)
    || typeof identity.uploadIdempotencyKey !== 'string'
    || !IDEMPOTENCY_KEY.test(identity.uploadIdempotencyKey)
    || typeof identity.originalObjectKey !== 'string'
    || typeof identity.originalSha256 !== 'string' || !SHA256.test(identity.originalSha256)
    || typeof identity.originalMimeType !== 'string' || !MIME_TYPES.has(identity.originalMimeType)
    || !Number.isSafeInteger(identity.originalBytes)
    || (identity.originalBytes as number) < 1
    || (identity.originalBytes as number) > MAX_ORIGINAL_BYTES
    || typeof identity.mutationId !== 'string' || !MUTATION_ID.test(identity.mutationId)) fail()

  const key = ORIGINAL_KEY.exec(identity.originalObjectKey)
  if (key === null || key[1] !== identity.submissionId || key[2] !== identity.photoId) fail()
}

function identitiesMatch(
  expected: Readonly<GalleryUploadExpectedIdentity>,
  photo: Readonly<GalleryUploadCommittedPhotoEvidence>,
  audit: Readonly<GalleryUploadCommittedAuditEvidence>,
): boolean {
  return IDENTITY_FIELDS.every((field) => expected[field] === photo[field])
    && photo.lastMutationId === expected.mutationId
    && audit.action === 'photo.uploaded'
    && audit.photoId === expected.photoId
    && audit.submissionId === expected.submissionId
    && audit.idempotencyKey === expected.uploadIdempotencyKey
}

function snapshotRecord(
  value: unknown,
  allowedFields: readonly string[],
  allowSubset = false,
  checkProxy = true,
): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail()
  let prototype: object | null
  let keys: (string | symbol)[]
  let descriptors: PropertyDescriptorMap
  try {
    prototype = Object.getPrototypeOf(value)
    keys = Reflect.ownKeys(value)
    descriptors = Object.getOwnPropertyDescriptors(value)
  } catch {
    fail()
  }
  if ((prototype !== Object.prototype && prototype !== null)
    || keys.some((key) => typeof key !== 'string')
    || (!allowSubset && keys.length !== allowedFields.length)
    || keys.some((key) => typeof key !== 'string' || !allowedFields.includes(key))) fail()

  const snapshot: Record<string, unknown> = Object.create(null)
  for (const key of keys as string[]) {
    const descriptor = descriptors[key]
    if (descriptor === undefined || !Object.hasOwn(descriptor, 'value')
      || typeof descriptor.get === 'function' || typeof descriptor.set === 'function') fail()
    snapshot[key] = descriptor.value
  }
  if (checkProxy) assertStructuredCloneable(value)
  return Object.freeze(snapshot)
}

function assertStructuredCloneable(value: unknown): void {
  if (typeof value !== 'object' || value === null) fail()
  try {
    // Proxies are not structured-cloneable. Call this only after all descriptors
    // in the exact schema have been checked so accessors are never evaluated.
    structuredClone(value)
  } catch {
    fail()
  }
}

function assertExactKeys(
  value: Readonly<Record<string, unknown>>,
  fields: readonly string[],
): void {
  const keys = Reflect.ownKeys(value)
  if (keys.length !== fields.length
    || keys.some((key) => typeof key !== 'string' || !fields.includes(key))) fail()
}

function project(
  value: Readonly<Record<string, unknown>>,
  fields: readonly string[],
): Readonly<Record<string, unknown>> {
  const projected: Record<string, unknown> = Object.create(null)
  for (const field of fields) projected[field] = value[field]
  return projected
}

function decision(kind: GalleryUploadPersistenceOutcomeKind): GalleryUploadPersistenceDecision {
  return Object.freeze({ kind, cleanupAllowed: false, safeRetry: 'FORBIDDEN' })
}

function fail(): never {
  throw new TypeError('Invalid Gallery upload persistence evidence.')
}
