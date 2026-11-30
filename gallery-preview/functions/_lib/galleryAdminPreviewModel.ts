export const GALLERY_ADMIN_PREVIEW_STATUSES = [
  'PENDING',
  'PROCESSING',
  'READY',
  'FAILED',
  'RETIRED',
] as const

export type GalleryAdminPreviewStatus = typeof GALLERY_ADMIN_PREVIEW_STATUSES[number]

export const GALLERY_ADMIN_PREVIEW_MIME_TYPE = 'image/webp' as const
export const GALLERY_ADMIN_PREVIEW_MAX_BYTES = 4 * 1024 * 1024
export const GALLERY_ADMIN_PREVIEW_MAX_LONGEST_EDGE = 480

export const GALLERY_ADMIN_PREVIEW_RESPONSE_POLICY = Object.freeze({
  source: 'METADATA_FREE_WEBP_DERIVATIVE',
  mimeType: GALLERY_ADMIN_PREVIEW_MIME_TYPE,
  originalFallback: false,
  clientSelectableSource: false,
} as const)

export interface GalleryAdminPreviewMetadataRow {
  readonly photoId: string
  readonly photoStatus: string
  readonly status: GalleryAdminPreviewStatus
  readonly version: number
  readonly attemptId: string | null
  readonly objectKey: string | null
  readonly mimeType: typeof GALLERY_ADMIN_PREVIEW_MIME_TYPE | null
  readonly byteLength: number | null
  readonly width: number | null
  readonly height: number | null
  readonly sourceSha256: string | null
  readonly claimedSourceSha256: string | null
  readonly errorCode: string | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly completedAt: string | null
}

const PHOTO_ID = /^photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const ATTEMPT_ID = /^attempt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const SHA256 = /^[0-9a-f]{64}$/u
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u
const ROW_FIELDS = new Set([
  'photoId', 'photoStatus', 'status', 'version', 'attemptId', 'objectKey', 'mimeType',
  'byteLength', 'width', 'height', 'sourceSha256', 'claimedSourceSha256', 'errorCode',
  'createdAt', 'updatedAt', 'completedAt',
])

export function isCanonicalGalleryPhotoId(value: unknown): value is string {
  return typeof value === 'string' && PHOTO_ID.test(value)
}

export function isCanonicalGalleryAdminPreviewAttemptId(value: unknown): value is string {
  return typeof value === 'string' && ATTEMPT_ID.test(value)
}

export function isGalleryAdminPreviewVersion(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0
}

export function buildGalleryAdminPreviewObjectKey(
  photoId: string,
  version: number,
  attemptId: string,
): string {
  if (!isCanonicalGalleryPhotoId(photoId)
    || !isGalleryAdminPreviewVersion(version)
    || !isCanonicalGalleryAdminPreviewAttemptId(attemptId)) {
    throw new TypeError('Invalid Gallery admin preview object identity.')
  }
  return `admin-preview/${photoId}/v${version}/${attemptId}/preview.webp`
}

export function parseGalleryAdminPreviewMetadataRow(value: unknown): GalleryAdminPreviewMetadataRow {
  const row = snapshotPlainDataRecord(value)
  if (!isCanonicalGalleryPhotoId(row.photoId)
    || typeof row.photoStatus !== 'string'
    || !isStatus(row.status)
    || !isGalleryAdminPreviewVersion(row.version)
    || !isNullableAttemptId(row.attemptId)
    || !isNullableString(row.objectKey)
    || !isNullableMimeType(row.mimeType)
    || !isNullablePositiveInteger(row.byteLength, GALLERY_ADMIN_PREVIEW_MAX_BYTES)
    || !isNullablePositiveInteger(row.width)
    || !isNullablePositiveInteger(row.height)
    || !isNullableSha256(row.sourceSha256)
    || !isNullableSha256(row.claimedSourceSha256)
    || !isNullableErrorCode(row.errorCode)
    || !isCanonicalTimestamp(row.createdAt)
    || !isCanonicalTimestamp(row.updatedAt)
    || !isNullableTimestamp(row.completedAt)
    || row.updatedAt < row.createdAt
    || (row.completedAt !== null
      && (row.completedAt < row.createdAt || row.completedAt > row.updatedAt))) {
    fail()
  }
  const parsed = row as unknown as GalleryAdminPreviewMetadataRow
  if (!hasValidObjectIdentity(parsed) || !hasValidStateShape(parsed)) fail()
  return Object.freeze({ ...parsed })
}

export function isGalleryAdminPreviewReady(
  row: Readonly<GalleryAdminPreviewMetadataRow>,
): boolean {
  if (row.status !== 'READY'
    || row.photoStatus !== 'pending'
    || !isCanonicalGalleryPhotoId(row.photoId)
    || !isGalleryAdminPreviewVersion(row.version)
    || !isCanonicalGalleryAdminPreviewAttemptId(row.attemptId)
    || row.objectKey !== buildGalleryAdminPreviewObjectKey(row.photoId, row.version, row.attemptId)
    || row.mimeType !== GALLERY_ADMIN_PREVIEW_MIME_TYPE
    || !isPositiveInteger(row.byteLength, GALLERY_ADMIN_PREVIEW_MAX_BYTES)
    || !isPositiveInteger(row.width)
    || !isPositiveInteger(row.height)
    || Math.max(row.width, row.height) > GALLERY_ADMIN_PREVIEW_MAX_LONGEST_EDGE
    || typeof row.sourceSha256 !== 'string'
    || !SHA256.test(row.sourceSha256)
    || row.claimedSourceSha256 !== row.sourceSha256
    || row.errorCode !== null
    || !isCanonicalTimestamp(row.createdAt)
    || !isCanonicalTimestamp(row.updatedAt)
    || !isCanonicalTimestamp(row.completedAt)
    || row.updatedAt < row.createdAt
    || row.completedAt < row.createdAt
    || row.completedAt > row.updatedAt) {
    return false
  }
  return true
}

export function isValidGalleryAdminPreviewTransition(
  current: Readonly<GalleryAdminPreviewMetadataRow>,
  next: Readonly<GalleryAdminPreviewMetadataRow>,
): boolean {
  if (!isValidRow(current)
    || !isValidRow(next)
    || !sameImmutableIdentity(current, next)
    || next.updatedAt < current.updatedAt
    || current.status === 'RETIRED') {
    return false
  }
  if (next.status === 'RETIRED') {
    return next.version === current.version
      && next.attemptId === current.attemptId
      && next.objectKey === current.objectKey
      && next.claimedSourceSha256 === current.claimedSourceSha256
  }

  if (current.status === 'PENDING' && next.status === 'PROCESSING') {
    return current.photoStatus === 'pending'
      && next.photoStatus === 'pending'
      && current.version < Number.MAX_SAFE_INTEGER
      && next.version === current.version + 1
      && current.claimedSourceSha256 === null
      && typeof next.claimedSourceSha256 === 'string'
      && isProcessingIdentityValid(next)
  }
  if (current.status === 'PROCESSING' && (next.status === 'READY' || next.status === 'FAILED')) {
    return current.photoStatus === 'pending'
      && next.photoStatus === 'pending'
      && next.version === current.version
      && next.attemptId === current.attemptId
      && next.objectKey === current.objectKey
      && next.claimedSourceSha256 === current.claimedSourceSha256
      && (next.status !== 'READY' || isGalleryAdminPreviewReady(next))
  }
  return false
}

function hasValidStateShape(row: Readonly<GalleryAdminPreviewMetadataRow>): boolean {
  if (row.status === 'READY') return isGalleryAdminPreviewReady(row)
  if (row.status === 'PROCESSING') {
    return row.photoStatus === 'pending'
      && isProcessingIdentityValid(row)
      && typeof row.claimedSourceSha256 === 'string'
      && hasNoReadyOutputMetadata(row)
      && row.errorCode === null
      && row.completedAt === null
  }
  if (row.status === 'PENDING') {
    return row.photoStatus === 'pending'
      && row.version === 1
      && row.attemptId === null
      && row.objectKey === null
      && row.claimedSourceSha256 === null
      && hasNoReadyOutputMetadata(row)
      && row.errorCode === null
      && row.completedAt === null
  }
  if (row.status === 'FAILED') {
    return row.photoStatus === 'pending'
      && isProcessingIdentityValid(row)
      && typeof row.claimedSourceSha256 === 'string'
      && hasNoReadyOutputMetadata(row)
      && row.errorCode !== null
      && row.completedAt === null
  }
  return row.attemptId === null
    ? row.claimedSourceSha256 === null
    : typeof row.claimedSourceSha256 === 'string'
}

function hasValidObjectIdentity(row: Readonly<GalleryAdminPreviewMetadataRow>): boolean {
  if (row.objectKey === null) return row.attemptId === null
  return isCanonicalGalleryAdminPreviewAttemptId(row.attemptId)
    && row.objectKey === buildGalleryAdminPreviewObjectKey(row.photoId, row.version, row.attemptId)
}

function isValidRow(row: Readonly<GalleryAdminPreviewMetadataRow>): boolean {
  try {
    parseGalleryAdminPreviewMetadataRow(row)
    return true
  } catch {
    return false
  }
}

function isProcessingIdentityValid(row: Readonly<GalleryAdminPreviewMetadataRow>): boolean {
  return isCanonicalGalleryAdminPreviewAttemptId(row.attemptId)
    && row.objectKey === buildGalleryAdminPreviewObjectKey(row.photoId, row.version, row.attemptId)
}

function hasNoReadyOutputMetadata(row: Readonly<GalleryAdminPreviewMetadataRow>): boolean {
  return row.mimeType === null
    && row.byteLength === null
    && row.width === null
    && row.height === null
    && row.sourceSha256 === null
}

function sameImmutableIdentity(
  current: Readonly<GalleryAdminPreviewMetadataRow>,
  next: Readonly<GalleryAdminPreviewMetadataRow>,
): boolean {
  return current.photoId === next.photoId && current.createdAt === next.createdAt
}

function isStatus(value: unknown): value is GalleryAdminPreviewStatus {
  return typeof value === 'string' && (GALLERY_ADMIN_PREVIEW_STATUSES as readonly string[]).includes(value)
}

function snapshotPlainDataRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail()
  // A hostile Proxy can trap reflection itself and cannot be proven safe in JavaScript.
  // Repository callers must project D1 rows into fresh plain data objects before parsing.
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
    || keys.length !== ROW_FIELDS.size
    || keys.some((key) => typeof key !== 'string' || !ROW_FIELDS.has(key))) {
    fail()
  }
  const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const field of ROW_FIELDS) {
    const descriptor = descriptors[field]
    if (!descriptor
      || descriptor.enumerable !== true
      || !Object.prototype.hasOwnProperty.call(descriptor, 'value')
      || typeof descriptor.get === 'function'
      || typeof descriptor.set === 'function') {
      fail()
    }
    snapshot[field] = descriptor.value
  }
  return snapshot
}

function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !UTC_MILLISECONDS.test(value)) return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}

function isNullableTimestamp(value: unknown): value is string | null {
  return value === null || isCanonicalTimestamp(value)
}

function isNullableAttemptId(value: unknown): value is string | null {
  return value === null || isCanonicalGalleryAdminPreviewAttemptId(value)
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isNullableMimeType(value: unknown): value is typeof GALLERY_ADMIN_PREVIEW_MIME_TYPE | null {
  return value === null || value === GALLERY_ADMIN_PREVIEW_MIME_TYPE
}

function isPositiveInteger(value: unknown, maximum = Number.MAX_SAFE_INTEGER): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= maximum
}

function isNullablePositiveInteger(value: unknown, maximum = Number.MAX_SAFE_INTEGER): value is number | null {
  return value === null || isPositiveInteger(value, maximum)
}

function isNullableSha256(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && SHA256.test(value))
}

function isNullableErrorCode(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && ERROR_CODE.test(value))
}

function fail(): never {
  throw new TypeError('Invalid Gallery admin preview metadata row.')
}
