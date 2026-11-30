import { authenticateGalleryAdmin } from './galleryAdminAccess.ts'
import {
  GALLERY_ADMIN_PENDING_PHOTO_DEFAULT_LIMIT,
  GALLERY_ADMIN_PENDING_PHOTO_MAX_LIMIT,
  type GalleryAdminPendingPhoto,
  type GalleryAdminPendingPhotoCursor,
  type GalleryAdminPendingPhotoPage,
  type GalleryAdminPendingPhotoReader,
} from './galleryAdminPendingPhotoRepository.ts'
import type { GalleryPreviewEnv } from './env.ts'
import { galleryJsonError, galleryJsonSuccess } from './galleryHttp.ts'
import { withAuthenticatedGalleryAdminPreviewCapability } from './galleryAdminPreviewGenerationDiagnostics.ts'

export interface GalleryAdminPendingPhotosHandlerDependencies {
  readonly environment: Readonly<GalleryPreviewEnv>
  readonly repository: GalleryAdminPendingPhotoReader
}

const PATH = '/api/admin/gallery/photos'
const PHOTO_ID = /^photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SUBMISSION_ID = /^submission_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/
const BASE64URL = /^[A-Za-z0-9_-]+$/
const CURSOR_MAX_LENGTH = 256

export function createGalleryAdminPendingPhotosHandler(
  dependencies: Readonly<GalleryAdminPendingPhotosHandlerDependencies>,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    let authentication
    try {
      authentication = await authenticateGalleryAdmin(request, dependencies.environment)
    } catch {
      return galleryJsonError('INTERNAL_ERROR', { status: 503 })
    }
    if (!authentication.ok) return authentication.response

    if (request.method !== 'GET') return galleryJsonError('METHOD_NOT_ALLOWED', { status: 405 })
    const url = new URL(request.url)
    if (url.pathname !== PATH) return galleryJsonError('INVALID_REQUEST', { status: 400 })

    const entries = [...url.searchParams.entries()]
    if (entries.some(([key]) => key !== 'cursor' && key !== 'limit')
      || url.searchParams.getAll('cursor').length > 1
      || url.searchParams.getAll('limit').length > 1) {
      return galleryJsonError('INVALID_REQUEST', { status: 400 })
    }

    const rawLimit = url.searchParams.get('limit')
    const limit = rawLimit === null ? GALLERY_ADMIN_PENDING_PHOTO_DEFAULT_LIMIT : parseLimit(rawLimit)
    if (limit === null) return galleryJsonError('INVALID_REQUEST', { status: 400 })

    const rawCursor = url.searchParams.get('cursor')
    const cursor = rawCursor === null ? null : decodeGalleryAdminPendingPhotoCursor(rawCursor)
    if (rawCursor !== null && cursor === null) return galleryJsonError('INVALID_REQUEST', { status: 400 })

    try {
      const page = await dependencies.repository.listPendingPhotos({ cursor, limit })
      const safePage = validatePage(page, limit)
      const last = safePage.photos.at(-1)
      return withAuthenticatedGalleryAdminPreviewCapability(galleryJsonSuccess({
        photos: safePage.photos,
        nextCursor: safePage.hasMore && last
          ? encodeGalleryAdminPendingPhotoCursor({ createdAt: last.createdAt, photoId: last.photoId })
          : null,
      }), dependencies.environment)
    } catch {
      return galleryJsonError('INTERNAL_ERROR', { status: 503 })
    }
  }
}

export function encodeGalleryAdminPendingPhotoCursor(cursor: GalleryAdminPendingPhotoCursor): string {
  if (!isTimestamp(cursor.createdAt) || !PHOTO_ID.test(cursor.photoId)) throw new Error('Invalid cursor.')
  const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, createdAt: cursor.createdAt, photoId: cursor.photoId }))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

export function decodeGalleryAdminPendingPhotoCursor(value: string): GalleryAdminPendingPhotoCursor | null {
  if (value.length < 1 || value.length > CURSOR_MAX_LENGTH || !BASE64URL.test(value)) return null
  try {
    const standard = value.replaceAll('-', '+').replaceAll('_', '/')
    const binary = atob(standard + '='.repeat((4 - standard.length % 4) % 4))
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const parsed: unknown = JSON.parse(decoded)
    if (!isExactObject(parsed, ['v', 'createdAt', 'photoId']) || parsed.v !== 1
      || typeof parsed.createdAt !== 'string' || typeof parsed.photoId !== 'string'
      || !isTimestamp(parsed.createdAt) || !PHOTO_ID.test(parsed.photoId)) return null
    const cursor = { createdAt: parsed.createdAt, photoId: parsed.photoId }
    const canonicalJson = JSON.stringify({ v: 1, ...cursor })
    if (decoded !== canonicalJson || encodeGalleryAdminPendingPhotoCursor(cursor) !== value) return null
    return cursor
  } catch {
    return null
  }
}

function parseLimit(value: string): number | null {
  if (!/^[1-9][0-9]*$/u.test(value)) return null
  const limit = Number(value)
  return Number.isSafeInteger(limit) && limit <= GALLERY_ADMIN_PENDING_PHOTO_MAX_LIMIT ? limit : null
}

function validatePage(value: unknown, limit: number): GalleryAdminPendingPhotoPage {
  if (!isExactObject(value, ['photos', 'hasMore']) || !Array.isArray(value.photos)
    || typeof value.hasMore !== 'boolean' || value.photos.length > limit
    || (value.hasMore && value.photos.length === 0)) throw new Error('Invalid repository result.')
  const photos = value.photos.map(validatePhoto)
  for (let index = 1; index < photos.length; index += 1) {
    const previous = photos[index - 1] as GalleryAdminPendingPhoto
    const current = photos[index] as GalleryAdminPendingPhoto
    if (current.createdAt < previous.createdAt
      || (current.createdAt === previous.createdAt && current.photoId <= previous.photoId)) {
      throw new Error('Invalid repository ordering.')
    }
  }
  return { photos, hasMore: value.hasMore }
}

function validatePhoto(value: unknown): GalleryAdminPendingPhoto {
  if (!isExactObject(value, [
    'photoId', 'submissionId', 'status', 'takenDate', 'photographerName',
    'stadium', 'description', 'createdAt', ...(value && typeof value === 'object' && 'purgeAfter' in value ? ['purgeAfter'] : []),
    ...(value && typeof value === 'object' && 'cleanupBlocked' in value ? ['cleanupBlocked'] : []),
  ])) throw new Error('Invalid photo result.')
  if (typeof value.photoId !== 'string' || !PHOTO_ID.test(value.photoId)
    || typeof value.submissionId !== 'string' || !SUBMISSION_ID.test(value.submissionId)
    || value.status !== 'pending'
    || typeof value.takenDate !== 'string' || !isCalendarDate(value.takenDate)
    || typeof value.photographerName !== 'string' || value.photographerName.trim().length < 1
    || value.photographerName.trim().length > 100
    || !isNullableBoundedString(value.stadium, 120)
    || !isNullableBoundedString(value.description, 1000)
    || typeof value.createdAt !== 'string' || !isTimestamp(value.createdAt)
    || (value.purgeAfter !== undefined && (typeof value.purgeAfter !== 'string' || !isTimestamp(value.purgeAfter)))
    || (value.cleanupBlocked !== undefined && value.cleanupBlocked !== true)) {
    throw new Error('Invalid photo result.')
  }
  return {
    photoId: value.photoId,
    submissionId: value.submissionId,
    status: 'pending',
    takenDate: value.takenDate,
    photographerName: value.photographerName,
    stadium: value.stadium,
    description: value.description,
    createdAt: value.createdAt,
    ...(value.purgeAfter === undefined ? {} : { purgeAfter: value.purgeAfter }),
    ...(value.cleanupBlocked === true ? { cleanupBlocked: true } : {}),
  }
}

function isExactObject(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const actual = Object.keys(value).sort()
  return actual.length === keys.length && keys.slice().sort().every((key, index) => actual[index] === key)
}

function isNullableBoundedString(value: unknown, maximum: number): value is string | null {
  return value === null || (typeof value === 'string' && value.trim().length >= 1 && value.trim().length <= maximum)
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
