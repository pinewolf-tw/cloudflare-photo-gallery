import { authenticateGalleryAdmin } from './galleryAdminAccess.ts'
import {
  GALLERY_ADMIN_PROCESSING_FAILED_PHOTO_DEFAULT_LIMIT,
  GALLERY_ADMIN_PROCESSING_FAILED_PHOTO_MAX_LIMIT,
  type GalleryAdminProcessingFailedPhoto,
  type GalleryAdminProcessingFailedPhotoCursor,
  type GalleryAdminProcessingFailedPhotoPage,
  type GalleryAdminProcessingFailedPhotoReader,
} from './galleryAdminProcessingFailedPhotoRepository.ts'
import type { GalleryPreviewEnv } from './env.ts'
import { galleryJsonError, galleryJsonSuccess } from './galleryHttp.ts'

export interface GalleryAdminProcessingFailedPhotosHandlerDependencies {
  readonly environment: Readonly<GalleryPreviewEnv>
  readonly createRepository: () => GalleryAdminProcessingFailedPhotoReader
}

const PATH = '/api/admin/gallery/photos/processing-failed'
const PHOTO_ID = /^photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/u
const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u
const BASE64URL = /^[A-Za-z0-9_-]+$/u
const CURSOR_MAX_LENGTH = 256

export function createGalleryAdminProcessingFailedPhotosHandler(
  dependencies: Readonly<GalleryAdminProcessingFailedPhotosHandlerDependencies>,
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
    const limit = rawLimit === null ? GALLERY_ADMIN_PROCESSING_FAILED_PHOTO_DEFAULT_LIMIT : parseLimit(rawLimit)
    if (limit === null) return galleryJsonError('INVALID_REQUEST', { status: 400 })
    const rawCursor = url.searchParams.get('cursor')
    const cursor = rawCursor === null ? null : decodeGalleryAdminProcessingFailedPhotoCursor(rawCursor)
    if (rawCursor !== null && cursor === null) return galleryJsonError('INVALID_REQUEST', { status: 400 })

    try {
      const repository = dependencies.createRepository()
      const page = validatePage(await repository.listProcessingFailedPhotos({ cursor, limit }), limit)
      const last = page.photos.at(-1)
      return galleryJsonSuccess({
        photos: page.photos,
        nextCursor: page.hasMore && last
          ? encodeGalleryAdminProcessingFailedPhotoCursor({ createdAt: last.createdAt, photoId: last.photoId })
          : null,
      })
    } catch {
      return galleryJsonError('INTERNAL_ERROR', { status: 503 })
    }
  }
}

export function encodeGalleryAdminProcessingFailedPhotoCursor(cursor: GalleryAdminProcessingFailedPhotoCursor): string {
  if (!isTimestamp(cursor.createdAt) || !PHOTO_ID.test(cursor.photoId)) throw new Error('Invalid cursor.')
  const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, createdAt: cursor.createdAt, photoId: cursor.photoId }))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

export function decodeGalleryAdminProcessingFailedPhotoCursor(value: string): GalleryAdminProcessingFailedPhotoCursor | null {
  if (value.length < 1 || value.length > CURSOR_MAX_LENGTH || !BASE64URL.test(value)) return null
  try {
    const standard = value.replaceAll('-', '+').replaceAll('_', '/')
    const binary = atob(standard + '='.repeat((4 - standard.length % 4) % 4))
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(binary, (character) => character.charCodeAt(0)),
    )
    const parsed: unknown = JSON.parse(decoded)
    if (!isExactObject(parsed, ['v', 'createdAt', 'photoId']) || parsed.v !== 1
      || typeof parsed.createdAt !== 'string' || typeof parsed.photoId !== 'string'
      || !isTimestamp(parsed.createdAt) || !PHOTO_ID.test(parsed.photoId)) return null
    const cursor = { createdAt: parsed.createdAt, photoId: parsed.photoId }
    const canonicalJson = JSON.stringify({ v: 1, ...cursor })
    if (decoded !== canonicalJson || encodeGalleryAdminProcessingFailedPhotoCursor(cursor) !== value) return null
    return cursor
  } catch {
    return null
  }
}

function parseLimit(value: string): number | null {
  if (!/^[1-9][0-9]*$/u.test(value)) return null
  const limit = Number(value)
  return Number.isSafeInteger(limit) && limit <= GALLERY_ADMIN_PROCESSING_FAILED_PHOTO_MAX_LIMIT ? limit : null
}

function validatePage(value: unknown, limit: number): GalleryAdminProcessingFailedPhotoPage {
  if (!isExactObject(value, ['photos', 'hasMore']) || !Array.isArray(value.photos)
    || typeof value.hasMore !== 'boolean' || value.photos.length > limit
    || (value.hasMore && value.photos.length === 0)) throw new Error('Invalid repository result.')
  const photos = value.photos.map(validatePhoto)
  for (let index = 1; index < photos.length; index += 1) {
    const previous = photos[index - 1] as GalleryAdminProcessingFailedPhoto
    const current = photos[index] as GalleryAdminProcessingFailedPhoto
    if (current.createdAt < previous.createdAt
      || (current.createdAt === previous.createdAt && current.photoId <= previous.photoId)) {
      throw new Error('Invalid repository ordering.')
    }
  }
  return { photos, hasMore: value.hasMore }
}

function validatePhoto(value: unknown): GalleryAdminProcessingFailedPhoto {
  if (!isExactObject(value, [
    'photoId', 'status', 'takenDate', 'photographerName', 'stadium', 'description',
    'createdAt', 'updatedAt', 'processingErrorCode',
  ]) || typeof value.photoId !== 'string' || !PHOTO_ID.test(value.photoId)
    || value.status !== 'processing_failed' || typeof value.takenDate !== 'string' || !isCalendarDate(value.takenDate)
    || typeof value.photographerName !== 'string' || !isSafeText(value.photographerName, 100)
    || !isNullableSafeText(value.stadium, 120) || !isNullableSafeText(value.description, 1_000)
    || typeof value.createdAt !== 'string' || !isTimestamp(value.createdAt)
    || typeof value.updatedAt !== 'string' || !isTimestamp(value.updatedAt) || value.updatedAt < value.createdAt
    || (value.processingErrorCode !== null
      && (typeof value.processingErrorCode !== 'string' || !SAFE_ERROR_CODE.test(value.processingErrorCode)))) {
    throw new Error('Invalid photo result.')
  }
  return { photoId: value.photoId, status: 'processing_failed', takenDate: value.takenDate,
    photographerName: value.photographerName, stadium: value.stadium as string | null,
    description: value.description as string | null, createdAt: value.createdAt, updatedAt: value.updatedAt,
    processingErrorCode: value.processingErrorCode as string | null }
}

function isExactObject(value: unknown, expected: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value).sort()
  const sorted = [...expected].sort()
  return keys.length === sorted.length && keys.every((key, index) => key === sorted[index])
}

function isSafeText(value: string, maximum: number): boolean {
  return value === value.trim() && value.length >= 1 && value.length <= maximum
    && !/[\u0000-\u001f\u007f]/u.test(value)
}

function isNullableSafeText(value: unknown, maximum: number): boolean {
  return value === null || (typeof value === 'string' && isSafeText(value, maximum))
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
