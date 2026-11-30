export const GALLERY_ADMIN_PROCESSING_FAILED_PHOTO_DEFAULT_LIMIT = 20
export const GALLERY_ADMIN_PROCESSING_FAILED_PHOTO_MAX_LIMIT = 50

export interface GalleryAdminProcessingFailedPhotoCursor {
  readonly createdAt: string
  readonly photoId: string
}

export interface GalleryAdminProcessingFailedPhoto {
  readonly photoId: string
  readonly status: 'processing_failed'
  readonly takenDate: string
  readonly photographerName: string
  readonly stadium: string | null
  readonly description: string | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly processingErrorCode: string | null
}

export interface GalleryAdminProcessingFailedPhotoPage {
  readonly photos: readonly GalleryAdminProcessingFailedPhoto[]
  readonly hasMore: boolean
}

export interface GalleryAdminProcessingFailedPhotoReader {
  listProcessingFailedPhotos(options?: Readonly<{
    cursor?: GalleryAdminProcessingFailedPhotoCursor | null
    limit?: number
  }>): Promise<GalleryAdminProcessingFailedPhotoPage>
}

type D1Row = Record<string, unknown>

const PHOTO_ID = /^photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/u
const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u

const LIST_PROCESSING_FAILED_PHOTOS_SQL = `
  SELECT id, status, taken_date, photographer_name, stadium, description,
         created_at, updated_at, processing_error_code
  FROM gallery_photos
  WHERE status = 'processing_failed'
    AND (
      ? IS NULL
      OR created_at > ?
      OR (created_at = ? AND id > ?)
    )
  ORDER BY created_at ASC, id ASC
  LIMIT ?
`

export class GalleryAdminProcessingFailedPhotoRepositoryError extends Error {
  readonly code: 'DATABASE' | 'DATA_INTEGRITY'
  readonly cause: unknown

  constructor(code: 'DATABASE' | 'DATA_INTEGRITY', cause: unknown = null) {
    super(code === 'DATABASE' ? 'Processing-failed photo read failed.' : 'Processing-failed photo data is invalid.')
    this.name = 'GalleryAdminProcessingFailedPhotoRepositoryError'
    this.code = code
    this.cause = cause
  }
}

export class GalleryAdminProcessingFailedPhotoRepository implements GalleryAdminProcessingFailedPhotoReader {
  private readonly database: D1Database

  constructor(database: D1Database) {
    this.database = database
  }

  async listProcessingFailedPhotos(options: Readonly<{
    cursor?: GalleryAdminProcessingFailedPhotoCursor | null
    limit?: number
  }> = {}): Promise<GalleryAdminProcessingFailedPhotoPage> {
    const limit = options.limit ?? GALLERY_ADMIN_PROCESSING_FAILED_PHOTO_DEFAULT_LIMIT
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > GALLERY_ADMIN_PROCESSING_FAILED_PHOTO_MAX_LIMIT) {
      throw new GalleryAdminProcessingFailedPhotoRepositoryError('DATA_INTEGRITY')
    }
    const cursor = options.cursor ?? null
    if (cursor !== null && (!isTimestamp(cursor.createdAt) || !PHOTO_ID.test(cursor.photoId))) {
      throw new GalleryAdminProcessingFailedPhotoRepositoryError('DATA_INTEGRITY')
    }

    let result: D1Result<D1Row>
    try {
      result = await this.database.prepare(LIST_PROCESSING_FAILED_PHOTOS_SQL).bind(
        cursor?.createdAt ?? null,
        cursor?.createdAt ?? null,
        cursor?.createdAt ?? null,
        cursor?.photoId ?? null,
        limit + 1,
      ).all<D1Row>()
    } catch (cause) {
      throw new GalleryAdminProcessingFailedPhotoRepositoryError('DATABASE', cause)
    }
    if (!Array.isArray(result.results)) throw new GalleryAdminProcessingFailedPhotoRepositoryError('DATA_INTEGRITY')
    const rows = result.results.map(parseRow)
    return { photos: rows.slice(0, limit), hasMore: rows.length > limit }
  }
}

function parseRow(row: D1Row): GalleryAdminProcessingFailedPhoto {
  if (!isExactObject(row, [
    'id', 'status', 'taken_date', 'photographer_name', 'stadium', 'description',
    'created_at', 'updated_at', 'processing_error_code',
  ])) integrity()
  const photoId = requiredString(row.id)
  const status = requiredString(row.status)
  const takenDate = requiredString(row.taken_date)
  const photographerName = requiredString(row.photographer_name)
  const stadium = nullableString(row.stadium)
  const description = nullableString(row.description)
  const createdAt = requiredString(row.created_at)
  const updatedAt = requiredString(row.updated_at)
  const processingErrorCode = nullableString(row.processing_error_code)
  if (!PHOTO_ID.test(photoId) || status !== 'processing_failed' || !isCalendarDate(takenDate)
    || !isSafeText(photographerName, 100) || !isNullableSafeText(stadium, 120)
    || !isNullableSafeText(description, 1_000) || !isTimestamp(createdAt) || !isTimestamp(updatedAt)
    || updatedAt < createdAt || (processingErrorCode !== null && !SAFE_ERROR_CODE.test(processingErrorCode))) integrity()
  return { photoId, status: 'processing_failed', takenDate, photographerName, stadium, description,
    createdAt, updatedAt, processingErrorCode }
}

function isExactObject(value: unknown, expected: readonly string[]): value is D1Row {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value).sort()
  const sorted = [...expected].sort()
  return keys.length === sorted.length && keys.every((key, index) => key === sorted[index])
}

function requiredString(value: unknown): string {
  if (typeof value !== 'string') integrity()
  return value
}

function nullableString(value: unknown): string | null {
  if (value !== null && typeof value !== 'string') integrity()
  return value
}

function isSafeText(value: string, maximum: number): boolean {
  return value === value.trim() && value.length >= 1 && value.length <= maximum
    && !/[\u0000-\u001f\u007f]/u.test(value)
}

function isNullableSafeText(value: string | null, maximum: number): boolean {
  return value === null || isSafeText(value, maximum)
}

function isCalendarDate(value: string): boolean {
  const milliseconds = Date.parse(`${value}T00:00:00.000Z`)
  return CALENDAR_DATE.test(value) && Number.isFinite(milliseconds)
    && new Date(milliseconds).toISOString().slice(0, 10) === value
}

function isTimestamp(value: string): boolean {
  const milliseconds = Date.parse(value)
  return UTC_MILLISECONDS.test(value) && Number.isFinite(milliseconds)
    && new Date(milliseconds).toISOString() === value
}

function integrity(): never {
  throw new GalleryAdminProcessingFailedPhotoRepositoryError('DATA_INTEGRITY')
}
