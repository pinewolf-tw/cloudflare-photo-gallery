import { NO_PUBLISHER } from './galleryPhotoLifecycle.ts'

export const GALLERY_ADMIN_PENDING_PHOTO_DEFAULT_LIMIT = 25
export const GALLERY_ADMIN_PENDING_PHOTO_MAX_LIMIT = 50

export interface GalleryAdminPendingPhotoCursor {
  readonly createdAt: string
  readonly photoId: string
}

export interface GalleryAdminPendingPhoto {
  readonly photoId: string
  readonly submissionId: string
  readonly status: 'pending'
  readonly takenDate: string
  readonly photographerName: string
  readonly stadium: string | null
  readonly description: string | null
  readonly createdAt: string
  readonly purgeAfter?: string
  readonly cleanupBlocked?: true
}

export interface GalleryAdminPendingPhotoPage {
  readonly photos: readonly GalleryAdminPendingPhoto[]
  readonly hasMore: boolean
}

export interface GalleryAdminPendingPhotoReader {
  listPendingPhotos(options?: Readonly<{
    cursor?: GalleryAdminPendingPhotoCursor | null
    limit?: number
  }>): Promise<GalleryAdminPendingPhotoPage>
}

type D1Row = Record<string, unknown>

const PHOTO_ID = /^photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SUBMISSION_ID = /^submission_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/

const LIST_PENDING_PHOTOS_SQL = `
  SELECT id, submission_id, status, taken_date, photographer_name,
         stadium, description, created_at, purge_after, NOT (${NO_PUBLISHER}) AS cleanup_blocked
  FROM gallery_photos
  WHERE status = 'pending'
    AND (
      ? IS NULL
      OR created_at > ?
      OR (created_at = ? AND id > ?)
    )
  ORDER BY created_at ASC, id ASC
  LIMIT ?
`

export class GalleryAdminPendingPhotoRepositoryError extends Error {
  readonly code: 'DATABASE' | 'DATA_INTEGRITY'
  readonly cause: unknown

  constructor(code: 'DATABASE' | 'DATA_INTEGRITY', cause: unknown = null) {
    super(code === 'DATABASE' ? 'Pending photo read failed.' : 'Pending photo data is invalid.')
    this.name = 'GalleryAdminPendingPhotoRepositoryError'
    this.code = code
    this.cause = cause
  }
}

export class GalleryAdminPendingPhotoRepository implements GalleryAdminPendingPhotoReader {
  private readonly database: D1Database

  constructor(database: D1Database) {
    this.database = database
  }

  async listPendingPhotos(options: Readonly<{
    cursor?: GalleryAdminPendingPhotoCursor | null
    limit?: number
  }> = {}): Promise<GalleryAdminPendingPhotoPage> {
    const limit = options.limit ?? GALLERY_ADMIN_PENDING_PHOTO_DEFAULT_LIMIT
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > GALLERY_ADMIN_PENDING_PHOTO_MAX_LIMIT) {
      throw new GalleryAdminPendingPhotoRepositoryError('DATA_INTEGRITY')
    }
    const cursor = options.cursor ?? null
    if (cursor !== null && (!isTimestamp(cursor.createdAt) || !PHOTO_ID.test(cursor.photoId))) {
      throw new GalleryAdminPendingPhotoRepositoryError('DATA_INTEGRITY')
    }

    let result: D1Result<D1Row>
    try {
      result = await this.database.prepare(LIST_PENDING_PHOTOS_SQL).bind(
        cursor?.createdAt ?? null,
        cursor?.createdAt ?? null,
        cursor?.createdAt ?? null,
        cursor?.photoId ?? null,
        limit + 1,
      ).all<D1Row>()
    } catch (cause) {
      throw new GalleryAdminPendingPhotoRepositoryError('DATABASE', cause)
    }
    if (!Array.isArray(result.results)) {
      throw new GalleryAdminPendingPhotoRepositoryError('DATA_INTEGRITY')
    }
    const rows = result.results.map(parseRow)
    return { photos: rows.slice(0, limit), hasMore: rows.length > limit }
  }
}

function parseRow(row: D1Row): GalleryAdminPendingPhoto {
  if (!isExactObject(row, [
    'id', 'submission_id', 'status', 'taken_date', 'photographer_name',
    'stadium', 'description', 'created_at', ...('purge_after' in row ? ['purge_after'] : []),
    ...('cleanup_blocked' in row ? ['cleanup_blocked'] : []),
  ])) integrity()
  const photoId = requiredString(row.id)
  const submissionId = requiredString(row.submission_id)
  const status = requiredString(row.status)
  const takenDate = requiredString(row.taken_date)
  const photographerName = requiredString(row.photographer_name)
  const stadium = nullableString(row.stadium)
  const description = nullableString(row.description)
  const createdAt = requiredString(row.created_at)
  if (!PHOTO_ID.test(photoId) || !SUBMISSION_ID.test(submissionId) || status !== 'pending'
    || !isCalendarDate(takenDate) || photographerName.trim().length < 1 || photographerName.trim().length > 100
    || (stadium !== null && (stadium.trim().length < 1 || stadium.trim().length > 120))
    || (description !== null && (description.trim().length < 1 || description.trim().length > 1000))
    || !isTimestamp(createdAt)) integrity()
  const purgeAfter = row.purge_after
  if (row.cleanup_blocked !== undefined && row.cleanup_blocked !== 0 && row.cleanup_blocked !== 1) integrity()
  if (purgeAfter != null && (typeof purgeAfter !== 'string' || !isTimestamp(purgeAfter))) integrity()
  return { photoId, submissionId, status, takenDate, photographerName, stadium, description, createdAt,
    ...(purgeAfter == null ? {} : { purgeAfter }),
    ...(row.cleanup_blocked === 1 ? { cleanupBlocked: true as const } : {}) }
}

function isExactObject(value: unknown, keys: readonly string[]): value is D1Row {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const actual = Object.keys(value).sort()
  return actual.length === keys.length && keys.slice().sort().every((key, index) => actual[index] === key)
}

function requiredString(value: unknown): string {
  if (typeof value !== 'string') integrity()
  return value
}

function nullableString(value: unknown): string | null {
  if (value === null) return null
  return requiredString(value)
}

function isTimestamp(value: string): boolean {
  const milliseconds = Date.parse(value)
  return UTC_MILLISECONDS.test(value) && Number.isFinite(milliseconds)
    && new Date(milliseconds).toISOString() === value
}

function isCalendarDate(value: string): boolean {
  const milliseconds = Date.parse(`${value}T00:00:00.000Z`)
  return CALENDAR_DATE.test(value) && Number.isFinite(milliseconds)
    && new Date(milliseconds).toISOString().slice(0, 10) === value
}

function integrity(): never {
  throw new GalleryAdminPendingPhotoRepositoryError('DATA_INTEGRITY')
}
