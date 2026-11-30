import { GalleryServiceError, type StoredGalleryPhoto } from '../../../src/gallery/serviceTypes.ts'
import { authenticateGalleryAdmin } from './galleryAdminAccess.ts'
import { GalleryBodyReadError } from './galleryBodyReader.ts'
import type { GalleryPreviewEnv } from './env.ts'
import { galleryJsonError, galleryJsonSuccess } from './galleryHttp.ts'
import {
  GALLERY_JSON_BODY_LIMIT_BYTES,
  GalleryJsonParseError,
  parseGalleryJsonObject,
} from './galleryJsonParser.ts'

export interface GalleryAdminRejectPhotoService {
  rejectPhoto(photoId: string, adminId: string, idempotencyKey: string): Promise<StoredGalleryPhoto>
}

export interface GalleryAdminRejectPhotoHandlerDependencies {
  readonly environment: Readonly<GalleryPreviewEnv>
  readonly createService: () => GalleryAdminRejectPhotoService
}

const PHOTO_ID = 'photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const PATH = new RegExp(`^/api/admin/gallery/photos/(${PHOTO_ID})/reject$`, 'u')
const PHOTO_ID_PATTERN = new RegExp(`^${PHOTO_ID}$`, 'u')
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{16,128}$/u
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u

export function createGalleryAdminRejectPhotoHandler(
  dependencies: Readonly<GalleryAdminRejectPhotoHandlerDependencies>,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    let authentication
    try {
      authentication = await authenticateGalleryAdmin(request, dependencies.environment)
    } catch {
      return galleryJsonError('INTERNAL_ERROR', { status: 503 })
    }
    if (!authentication.ok) return authentication.response

    if (request.method !== 'POST') {
      return galleryJsonError('METHOD_NOT_ALLOWED', { status: 405, headers: { allow: 'POST' } })
    }
    const url = new URL(request.url)
    const match = PATH.exec(url.pathname)
    if (!match || url.search !== '') return galleryJsonError('INVALID_REQUEST', { status: 400 })

    let body: Record<string, unknown>
    try {
      body = await parseGalleryJsonObject(request, GALLERY_JSON_BODY_LIMIT_BYTES)
    } catch (error) {
      if (error instanceof GalleryJsonParseError) {
        return galleryJsonError(error.code, {
          status: error.code === 'UNSUPPORTED_MEDIA_TYPE' ? 415 : 400,
        })
      }
      if (error instanceof GalleryBodyReadError) {
        return galleryJsonError(error.code, {
          status: error.code === 'BODY_TOO_LARGE' ? 413 : 400,
        })
      }
      return galleryJsonError('INVALID_REQUEST', { status: 400 })
    }
    if (!hasExactKeys(body, ['idempotencyKey'])
      || typeof body.idempotencyKey !== 'string'
      || !IDEMPOTENCY_KEY.test(body.idempotencyKey)) {
      return galleryJsonError('INVALID_REQUEST', { status: 400 })
    }

    let service: GalleryAdminRejectPhotoService
    try {
      service = dependencies.createService()
    } catch {
      return galleryJsonError('INTERNAL_ERROR', { status: 503 })
    }

    try {
      const photo = await service.rejectPhoto(
        match[1] as string,
        authentication.identity.email,
        body.idempotencyKey,
      )
      const projection = projectRejectedPhoto(photo)
      if (projection === null) return galleryJsonError('INTERNAL_ERROR', { status: 503 })
      return galleryJsonSuccess(projection)
    } catch (error) {
      return mapServiceError(error)
    }
  }
}

function mapServiceError(error: unknown): Response {
  if (!(error instanceof GalleryServiceError)) {
    return galleryJsonError('INTERNAL_ERROR', { status: 503 })
  }
  if (error.code === 'PHOTO_NOT_FOUND') return galleryJsonError('INVALID_REQUEST', { status: 404 })
  if (error.code === 'REVIEW_CONFLICT') return galleryJsonError('INVALID_REQUEST', { status: 409 })
  return galleryJsonError('INTERNAL_ERROR', { status: 503 })
}

function projectRejectedPhoto(photo: Readonly<StoredGalleryPhoto>): Readonly<{
  photoId: string
  status: 'rejected'
  rejectedAt: string
  purgeAfter: string
}> | null {
  if (!PHOTO_ID_PATTERN.test(photo.id)
    || photo.status !== 'rejected'
    || typeof photo.rejectedAt !== 'string'
    || !isTimestamp(photo.rejectedAt)
    || typeof photo.purgeAfter !== 'string'
    || !isTimestamp(photo.purgeAfter)
    || photo.purgeAfter <= photo.rejectedAt) return null
  return Object.freeze({
    photoId: photo.id,
    status: 'rejected',
    rejectedAt: photo.rejectedAt,
    purgeAfter: photo.purgeAfter,
  })
}

function isTimestamp(value: string): boolean {
  const milliseconds = Date.parse(value)
  return UTC_MILLISECONDS.test(value)
    && Number.isFinite(milliseconds)
    && new Date(milliseconds).toISOString() === value
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value)
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key))
}
