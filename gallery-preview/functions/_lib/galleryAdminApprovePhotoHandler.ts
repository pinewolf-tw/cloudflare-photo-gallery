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

export interface GalleryAdminApprovePhotoService {
  approvePhoto(photoId: string, adminId: string, idempotencyKey: string): Promise<StoredGalleryPhoto>
}

export interface GalleryAdminApprovePhotoHandlerDependencies {
  readonly environment: Readonly<GalleryPreviewEnv>
  readonly createService: () => GalleryAdminApprovePhotoService
}

const PATH = /^\/api\/admin\/gallery\/photos\/(photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/approve$/u
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{16,128}$/u
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u

export function createGalleryAdminApprovePhotoHandler(
  dependencies: Readonly<GalleryAdminApprovePhotoHandlerDependencies>,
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
        const status = error.code === 'UNSUPPORTED_MEDIA_TYPE' ? 415 : 400
        return galleryJsonError(error.code, { status })
      }
      if (error instanceof GalleryBodyReadError) {
        const status = error.code === 'BODY_TOO_LARGE' ? 413 : 400
        return galleryJsonError(error.code, { status })
      }
      return galleryJsonError('INVALID_REQUEST', { status: 400 })
    }
    if (!hasExactKeys(body, ['idempotencyKey'])
      || typeof body.idempotencyKey !== 'string'
      || !IDEMPOTENCY_KEY.test(body.idempotencyKey)) {
      return galleryJsonError('INVALID_REQUEST', { status: 400 })
    }

    let service: GalleryAdminApprovePhotoService
    try {
      service = dependencies.createService()
    } catch {
      return galleryJsonError('INTERNAL_ERROR', { status: 503 })
    }

    try {
      const photo = await service.approvePhoto(
        match[1] as string,
        authentication.identity.email,
        body.idempotencyKey,
      )
      const projection = projectApprovedPhoto(photo)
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
  if (error.code === 'PROCESSING_CONFLICT' || error.code === 'PUBLISH_CONFLICT') {
    return galleryJsonError('INVALID_REQUEST', { status: 409 })
  }
  if (error.code === 'PUBLISH_OUTCOME_UNKNOWN') {
    return galleryJsonError('INTERNAL_ERROR', { status: 503 })
  }
  return galleryJsonError('INTERNAL_ERROR', { status: 503 })
}

function projectApprovedPhoto(photo: Readonly<StoredGalleryPhoto>): Readonly<{
  photoId: string
  status: 'approved'
  publishedAt: string
  activeVersion: number
}> | null {
  if (!PATH_ID.test(photo.id)
    || photo.status !== 'approved'
    || typeof photo.publishedAt !== 'string'
    || !isTimestamp(photo.publishedAt)
    || !Number.isSafeInteger(photo.activeVersion)
    || photo.activeVersion < 1) return null
  return Object.freeze({
    photoId: photo.id,
    status: 'approved',
    publishedAt: photo.publishedAt,
    activeVersion: photo.activeVersion,
  })
}

const PATH_ID = /^photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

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
