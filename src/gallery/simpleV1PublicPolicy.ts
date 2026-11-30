import type { StoredGalleryPhoto } from './serviceTypes.ts'

const CANONICAL_UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u

export function isSimpleV1GalleryPhotoPublic(photo: Readonly<StoredGalleryPhoto>): boolean {
  return photo.status === 'approved'
    && Number.isSafeInteger(photo.activeVersion)
    && photo.activeVersion > 0
    && isValidObjectKey(photo.activeDisplayObjectKey)
    && isValidObjectKey(photo.activeThumbnailObjectKey)
    && isCanonicalUtcTimestamp(photo.publishedAt)
}

function isValidObjectKey(value: string | null): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value === value.trim()
    && !/[\u0000-\u001f\u007f]/u.test(value)
}

function isCanonicalUtcTimestamp(value: string | null): value is string {
  if (typeof value !== 'string' || !CANONICAL_UTC_TIMESTAMP.test(value)) return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}
