import {
  buildGalleryAdminPreviewObjectKey,
  isCanonicalGalleryAdminPreviewAttemptId,
  isCanonicalGalleryPhotoId,
} from './galleryAdminPreviewModel.ts'

export const GALLERY_ADMIN_PREVIEW_FAILURE_AUTHORITY_STATUS =
  'LOCAL_ONLY_STRUCTURAL_AUTHORITY_NOT_PROCESSOR_ATTESTED' as const

export type GalleryAdminPreviewFailureStage =
  | 'ORIGINAL_READ'
  | 'IMAGE_PROCESS'
  | 'OUTPUT_VALIDATION'

export type GalleryAdminPreviewFailureClassification =
  | 'SOURCE_UNAVAILABLE'
  | 'WORKER_UNAVAILABLE'
  | 'WORKER_REJECTED'
  | 'INVALID_WORKER_RESPONSE'
  | 'DECODE_VALIDATION_FAILED'

export interface GalleryAdminPreviewFailureRecord {
  readonly photoId: string
  readonly version: 2
  readonly revision: 1
  readonly attemptId: string
  readonly exactObjectKey: string
  readonly claimedSourceSha256: string
  readonly expectedCreatedAt: string
  readonly attemptCreatedAt: string
  readonly observedAt: string
  readonly failureStage: GalleryAdminPreviewFailureStage
  readonly classification: GalleryAdminPreviewFailureClassification
  readonly r2PreviewEffect: 'NONE_CONFIRMED'
}

export interface GalleryAdminPreviewFailureCapability {
  readonly kind: 'SEALED_ADMIN_PREVIEW_FAILURE_CAPABILITY'
}

export interface GalleryAdminPreviewFailureIssuer {
  issue(record: GalleryAdminPreviewFailureRecord): GalleryAdminPreviewFailureCapability
}

export interface GalleryAdminPreviewFailureVerifier {
  verify(value: unknown): value is GalleryAdminPreviewFailureCapability
  read(capability: GalleryAdminPreviewFailureCapability): GalleryAdminPreviewFailureRecord
}

export interface GalleryAdminPreviewSealedFailureAuthority {
  readonly issuer: GalleryAdminPreviewFailureIssuer
  readonly verifier: GalleryAdminPreviewFailureVerifier
}

const RECORD_FIELDS = [
  'photoId', 'version', 'revision', 'attemptId', 'exactObjectKey', 'claimedSourceSha256',
  'expectedCreatedAt', 'attemptCreatedAt', 'observedAt', 'failureStage', 'classification',
  'r2PreviewEffect',
] as const

type RecordField = (typeof RECORD_FIELDS)[number]

export function createGalleryAdminPreviewSealedFailureAuthority(): GalleryAdminPreviewSealedFailureAuthority {
  const records = new WeakMap<object, GalleryAdminPreviewFailureRecord>()

  const issuer = Object.freeze({
    issue(value: GalleryAdminPreviewFailureRecord): GalleryAdminPreviewFailureCapability {
      const snapshot = snapshotFailureRecord(value)
      const capability = Object.freeze({
        kind: 'SEALED_ADMIN_PREVIEW_FAILURE_CAPABILITY' as const,
      })
      records.set(capability, snapshot)
      return capability
    },
  })

  const verifier = Object.freeze({
    verify(value: unknown): value is GalleryAdminPreviewFailureCapability {
      return typeof value === 'object' && value !== null && records.has(value)
    },
    read(capability: GalleryAdminPreviewFailureCapability): GalleryAdminPreviewFailureRecord {
      const stored = records.get(capability)
      if (stored === undefined) throw new TypeError('Untrusted Gallery Admin Preview failure capability.')
      return copyFailureRecord(stored)
    },
  })

  return Object.freeze({ issuer, verifier })
}

function snapshotFailureRecord(value: unknown): GalleryAdminPreviewFailureRecord {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError()
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const keys = Reflect.ownKeys(descriptors)
    if (keys.length !== RECORD_FIELDS.length || keys.some((key) => typeof key !== 'string')
      || RECORD_FIELDS.some((key) => !keys.includes(key))) throw new TypeError()
    const record = Object.create(null) as Record<RecordField, unknown>
    for (const key of RECORD_FIELDS) {
      const descriptor = descriptors[key]
      if (!descriptor || descriptor.enumerable !== true || !('value' in descriptor)
        || typeof descriptor.get === 'function' || typeof descriptor.set === 'function') throw new TypeError()
      const field = descriptor.value
      if (field !== null && (typeof field === 'object' || typeof field === 'function'
        || typeof field === 'symbol')) throw new TypeError()
      record[key] = field
    }
    if (!isCanonicalGalleryPhotoId(record.photoId) || record.version !== 2 || record.revision !== 1
      || !isCanonicalGalleryAdminPreviewAttemptId(record.attemptId)
      || record.exactObjectKey !== buildGalleryAdminPreviewObjectKey(record.photoId, 2, record.attemptId)
      || typeof record.claimedSourceSha256 !== 'string'
      || !/^[0-9a-f]{64}$/u.test(record.claimedSourceSha256)
      || !canonicalTimestamp(record.expectedCreatedAt)
      || !canonicalTimestamp(record.attemptCreatedAt)
      || !canonicalTimestamp(record.observedAt)
      || record.attemptCreatedAt < record.expectedCreatedAt
      || record.observedAt < record.attemptCreatedAt
      || !validFailurePair(record.failureStage, record.classification)
      || record.r2PreviewEffect !== 'NONE_CONFIRMED') throw new TypeError()
    return copyFailureRecord(record as unknown as GalleryAdminPreviewFailureRecord)
  } catch {
    throw new TypeError('Invalid Gallery Admin Preview failure record.')
  }
}

function copyFailureRecord(value: GalleryAdminPreviewFailureRecord): GalleryAdminPreviewFailureRecord {
  return Object.freeze({
    photoId: value.photoId,
    version: 2,
    revision: 1,
    attemptId: value.attemptId,
    exactObjectKey: value.exactObjectKey,
    claimedSourceSha256: value.claimedSourceSha256,
    expectedCreatedAt: value.expectedCreatedAt,
    attemptCreatedAt: value.attemptCreatedAt,
    observedAt: value.observedAt,
    failureStage: value.failureStage,
    classification: value.classification,
    r2PreviewEffect: 'NONE_CONFIRMED',
  })
}

function validFailurePair(stage: unknown, classification: unknown): boolean {
  if (stage === 'ORIGINAL_READ') return classification === 'SOURCE_UNAVAILABLE'
  if (stage === 'IMAGE_PROCESS') {
    return ['WORKER_UNAVAILABLE', 'WORKER_REJECTED', 'INVALID_WORKER_RESPONSE'].includes(
      String(classification),
    )
  }
  return stage === 'OUTPUT_VALIDATION'
    && ['INVALID_WORKER_RESPONSE', 'DECODE_VALIDATION_FAILED'].includes(String(classification))
}

function canonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return false
  const milliseconds = Date.parse(value)
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value
}
