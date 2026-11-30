import {
  buildGalleryAdminPreviewObjectKey,
  isCanonicalGalleryAdminPreviewAttemptId,
  isCanonicalGalleryPhotoId,
} from './galleryAdminPreviewModel.ts'
import type { GalleryAdminPreviewSourceIdentity } from './galleryAdminPreviewRepository.ts'

const SHA256 = /^[0-9a-f]{64}$/u
const PREVIEW_FIELDS = [
  'photoId', 'photoStatus', 'status', 'version', 'attemptId', 'objectKey', 'mimeType',
  'byteLength', 'width', 'height', 'sourceSha256', 'claimedSourceSha256', 'errorCode',
  'createdAt', 'updatedAt', 'completedAt',
] as const
const HISTORY_FIELDS = [
  'photoId', 'version', 'attemptId', 'exactObjectKey', 'attemptStatus', 'sourceSha256',
  'claimedSourceSha256', 'putOutcome', 'createdAt', 'updatedAt', 'completedAt',
] as const

export interface GalleryAdminPreviewProcessingSession {
  readonly kind: 'PROCESSING_SESSION_SNAPSHOT'
  readonly source: GalleryAdminPreviewSourceIdentity
  readonly revision: 1
  readonly claim: Readonly<{
    photoId: string
    expectedCreatedAt: string
    attemptId: string
    exactObjectKey: string
    claimedSourceSha256: string
    updatedAt: string
  }>
}

export function createGalleryAdminPreviewProcessingSession(
  repositoryResult: unknown,
): GalleryAdminPreviewProcessingSession {
  const result = exactRecord(repositoryResult, ['kind', 'source', 'current'])
  if (result.kind !== 'FOUND') integrity()
  const sourceValue = exactRecord(result.source, [
    'photoId', 'photoStatus', 'originalObjectKey', 'originalSha256', 'originalMimeType',
  ])
  const current = exactRecord(result.current, ['revision', 'preview', 'history'])
  const preview = exactRecord(current.preview, PREVIEW_FIELDS)
  const history = exactRecord(current.history, HISTORY_FIELDS)

  if (!isCanonicalGalleryPhotoId(sourceValue.photoId) || sourceValue.photoStatus !== 'pending'
    || typeof sourceValue.originalObjectKey !== 'string' || sourceValue.originalObjectKey.length < 1
    || typeof sourceValue.originalSha256 !== 'string' || !SHA256.test(sourceValue.originalSha256)
    || !['image/jpeg', 'image/png', 'image/webp'].includes(sourceValue.originalMimeType as string)) integrity()
  if (current.revision !== 1 || preview.photoId !== sourceValue.photoId
    || preview.photoStatus !== 'pending' || preview.status !== 'PROCESSING' || preview.version !== 2
    || !isCanonicalGalleryAdminPreviewAttemptId(preview.attemptId)
    || preview.objectKey !== buildGalleryAdminPreviewObjectKey(preview.photoId as string, 2, preview.attemptId)
    || typeof preview.claimedSourceSha256 !== 'string' || !SHA256.test(preview.claimedSourceSha256)
    || preview.claimedSourceSha256 !== sourceValue.originalSha256
    || preview.sourceSha256 !== null || preview.mimeType !== null || preview.byteLength !== null
    || preview.width !== null || preview.height !== null || preview.errorCode !== null
    || preview.completedAt !== null || !timestamp(preview.createdAt) || !timestamp(preview.updatedAt)
    || (preview.updatedAt as string) < (preview.createdAt as string)) integrity()
  if (history.photoId !== preview.photoId || history.version !== 2
    || history.attemptId !== preview.attemptId || history.exactObjectKey !== preview.objectKey
    || history.attemptStatus !== 'PROCESSING' || history.sourceSha256 !== null
    || history.claimedSourceSha256 !== preview.claimedSourceSha256
    || history.putOutcome !== 'UNKNOWN' || history.completedAt !== null
    || !timestamp(history.createdAt) || !timestamp(history.updatedAt)
    || history.createdAt !== history.updatedAt || history.updatedAt !== preview.updatedAt) integrity()

  const source = Object.freeze({
    photoId: sourceValue.photoId as string,
    photoStatus: 'pending' as const,
    originalObjectKey: sourceValue.originalObjectKey as string,
    originalSha256: sourceValue.originalSha256 as string,
    originalMimeType: sourceValue.originalMimeType as GalleryAdminPreviewSourceIdentity['originalMimeType'],
  })
  const claim = Object.freeze({
    photoId: preview.photoId as string,
    expectedCreatedAt: preview.createdAt as string,
    attemptId: preview.attemptId as string,
    exactObjectKey: preview.objectKey as string,
    claimedSourceSha256: preview.claimedSourceSha256 as string,
    updatedAt: preview.updatedAt as string,
  })
  return Object.freeze({ kind: 'PROCESSING_SESSION_SNAPSHOT' as const, source, revision: 1 as const, claim })
}

function exactRecord(value: unknown, fields: readonly string[]): Record<string, unknown> {
  try {
    if (typeof value !== 'object' || value === null) throw new TypeError()
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError()
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const keys = Reflect.ownKeys(descriptors)
    if (keys.length !== fields.length || keys.some((key) => typeof key !== 'string' || !fields.includes(key))) {
      throw new TypeError()
    }
    const snapshot: Record<string, unknown> = {}
    for (const field of fields) {
      const descriptor = descriptors[field]
      if (!descriptor || descriptor.enumerable !== true || !('value' in descriptor)) throw new TypeError()
      snapshot[field] = descriptor.value
    }
    return snapshot
  } catch {
    integrity()
  }
}

function timestamp(value: unknown): boolean {
  return typeof value === 'string'
    && /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/u.test(value)
    && new Date(value).toISOString() === value
}

function integrity(): never {
  throw new TypeError('Invalid authoritative PROCESSING session.')
}
