export const GALLERY_ADMIN_APPROVED_PHOTO_DEFAULT_LIMIT = 20
export const GALLERY_ADMIN_APPROVED_PHOTO_MAX_LIMIT = 50

export interface GalleryAdminApprovedPhotoCursor {
  readonly publishedAt: string
  readonly photoId: string
}

export interface GalleryAdminApprovedPhoto {
  readonly photoId: string
  readonly status: 'approved'
  readonly takenDate: string
  readonly photographerName: string
  readonly stadium: string | null
  readonly description: string | null
  readonly publishedAt: string
  readonly activeVersion: number
}

export interface GalleryAdminApprovedPhotoPage {
  readonly photos: readonly GalleryAdminApprovedPhoto[]
  readonly hasMore: boolean
}

export interface GalleryAdminApprovedPhotoReader {
  listApprovedPhotos(options?: Readonly<{
    cursor?: GalleryAdminApprovedPhotoCursor | null
    limit?: number
  }>): Promise<GalleryAdminApprovedPhotoPage>
}

type D1Row = Record<string, unknown>

const PHOTO_ID = /^photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/

const LIST_APPROVED_PHOTOS_SQL = `
  SELECT id, status, taken_date, photographer_name, stadium, description,
         published_at, active_version
  FROM gallery_photos
  WHERE status = 'approved'
    AND (
      ? IS NULL
      OR published_at < ?
      OR (published_at = ? AND id < ?)
    )
  ORDER BY published_at DESC, id DESC
  LIMIT ?
`

export class GalleryAdminApprovedPhotoRepositoryError extends Error {
  readonly code: 'DATABASE' | 'DATA_INTEGRITY'
  readonly cause: unknown

  constructor(code: 'DATABASE' | 'DATA_INTEGRITY', cause: unknown = null) {
    super(code === 'DATABASE' ? 'Approved photo read failed.' : 'Approved photo data is invalid.')
    this.name = 'GalleryAdminApprovedPhotoRepositoryError'
    this.code = code
    this.cause = cause
  }
}

export class GalleryAdminApprovedPhotoRepository implements GalleryAdminApprovedPhotoReader {
  private readonly database: D1Database

  constructor(database: D1Database) {
    this.database = database
  }

  async listApprovedPhotos(options: Readonly<{
    cursor?: GalleryAdminApprovedPhotoCursor | null
    limit?: number
  }> = {}): Promise<GalleryAdminApprovedPhotoPage> {
    const limit = options.limit ?? GALLERY_ADMIN_APPROVED_PHOTO_DEFAULT_LIMIT
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > GALLERY_ADMIN_APPROVED_PHOTO_MAX_LIMIT) {
      throw new GalleryAdminApprovedPhotoRepositoryError('DATA_INTEGRITY')
    }
    const cursor = options.cursor ?? null
    if (cursor !== null && (!isTimestamp(cursor.publishedAt) || !PHOTO_ID.test(cursor.photoId))) {
      throw new GalleryAdminApprovedPhotoRepositoryError('DATA_INTEGRITY')
    }

    let result: D1Result<D1Row>
    try {
      result = await this.database.prepare(LIST_APPROVED_PHOTOS_SQL).bind(
        cursor?.publishedAt ?? null,
        cursor?.publishedAt ?? null,
        cursor?.publishedAt ?? null,
        cursor?.photoId ?? null,
        limit + 1,
      ).all<D1Row>()
    } catch (cause) {
      throw new GalleryAdminApprovedPhotoRepositoryError('DATABASE', cause)
    }
    if (!Array.isArray(result.results)) {
      throw new GalleryAdminApprovedPhotoRepositoryError('DATA_INTEGRITY')
    }
    const rows = result.results.map(parseRow)
    return { photos: rows.slice(0, limit), hasMore: rows.length > limit }
  }
}

function parseRow(row: D1Row): GalleryAdminApprovedPhoto {
  if (!isExactObject(row, [
    'id', 'status', 'taken_date', 'photographer_name', 'stadium', 'description',
    'published_at', 'active_version',
  ])) integrity()
  const photoId = requiredString(row.id)
  const status = requiredString(row.status)
  const takenDate = requiredString(row.taken_date)
  const photographerName = requiredString(row.photographer_name)
  const stadium = nullableString(row.stadium)
  const description = nullableString(row.description)
  const publishedAt = requiredString(row.published_at)
  const activeVersion = row.active_version
  if (!PHOTO_ID.test(photoId) || status !== 'approved' || !isCalendarDate(takenDate)
    || !isSafeText(photographerName, 100) || !isNullableSafeText(stadium, 120)
    || !isNullableSafeText(description, 1_000) || !isTimestamp(publishedAt)
    || !Number.isSafeInteger(activeVersion) || (activeVersion as number) < 1) integrity()
  return { photoId, status: 'approved', takenDate, photographerName, stadium, description,
    publishedAt, activeVersion: activeVersion as number }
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
  throw new GalleryAdminApprovedPhotoRepositoryError('DATA_INTEGRITY')
}
