import { isValidGalleryTakenDate } from '../../../src/gallery/policy.ts'
import type { GalleryService } from '../../../src/gallery/service.ts'
import { GalleryServiceError, type StoredGalleryPhoto } from '../../../src/gallery/serviceTypes.ts'
import type { GalleryPhotoMetadata } from '../../../src/gallery/types.ts'
import { evaluateGalleryAnonymousApiGate, type GalleryAnonymousApiEnvironment } from './galleryApiGate.ts'
import { GalleryBodyReadError } from './galleryBodyReader.ts'
import { canonicalizeTrustedIp } from './galleryClientFingerprint.ts'
import { galleryJsonError, galleryJsonSuccess } from './galleryHttp.ts'
import {
  GALLERY_IMAGE_MAX_BYTES,
  GALLERY_MULTIPART_BODY_MAX_BYTES,
  GalleryMultipartError,
  parseGalleryMultipartUpload,
} from './galleryMultipart.ts'
import type { GalleryRateLimitComposition } from './galleryRateLimitComposition.ts'
import {
  parseExactGalleryRateLimitResponse,
  safeGalleryRetryAfterSeconds,
} from './galleryRateLimitResponseParser.ts'

const UPLOAD_PATH_PATTERN = /^\/api\/gallery\/submissions\/(submission_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/photos$/u
const PHOTO_ID_PATTERN = /^photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const UPLOAD_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u
const IDEMPOTENCY_KEY_PATTERN = /^upload_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const OPERATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const MULTIPART_BOUNDARY_PATTERN = /^[0-9A-Za-z'()+_,\-./:=? ]{0,69}[0-9A-Za-z'()+_,\-./:=?]$/u

export interface GalleryUploadPhotoHandlerDependencies {
  readonly environment: Readonly<GalleryAnonymousApiEnvironment>
  readonly rateLimit: Pick<GalleryRateLimitComposition, 'reserveUploadAttempt'>
  readonly service: Pick<GalleryService, 'uploadPhoto'>
  readonly extractTrustedCloudflareIp?: (request: Request) => string | null | undefined
  readonly nextOperationId?: () => string
}

export type GalleryUploadPhotoHandler = (request: Request) => Promise<Response>

export function createGalleryUploadPhotoHandler(
  dependencies: Readonly<GalleryUploadPhotoHandlerDependencies>,
): GalleryUploadPhotoHandler {
  const extractTrustedCloudflareIp = dependencies.extractTrustedCloudflareIp
    ?? ((request: Request) => request.headers.get('cf-connecting-ip'))
  const nextOperationId = dependencies.nextOperationId ?? (() => crypto.randomUUID())

  return async (request: Request): Promise<Response> => {
    if (!evaluateGalleryAnonymousApiGate(dependencies.environment).allowed) {
      return galleryJsonError('GALLERY_UPLOAD_DISABLED', { status: 503 })
    }
    if (request.method !== 'POST') {
      return galleryJsonError('METHOD_NOT_ALLOWED', { status: 405, headers: { allow: 'POST' } })
    }

    const contentType = request.headers.get('content-type')
    if (!isValidMultipartContentType(contentType)) {
      return galleryJsonError('UNSUPPORTED_MEDIA_TYPE', { status: 415 })
    }
    const declaredLength = parseDeclaredLength(request.headers.get('content-length'))
    if (declaredLength === 'invalid') return galleryJsonError('INVALID_CONTENT_LENGTH', { status: 400 })
    if (declaredLength !== null && declaredLength > GALLERY_MULTIPART_BODY_MAX_BYTES) {
      return galleryJsonError('BODY_TOO_LARGE', { status: 413 })
    }

    const match = UPLOAD_PATH_PATTERN.exec(new URL(request.url).pathname)
    if (!match) return galleryJsonError('INVALID_REQUEST', { status: 400 })
    const submissionId = match[1] as string
    const uploadToken = parseUploadAuthorization(request.headers.get('authorization'))
    const idempotencyKey = parseSingletonHeader(request.headers.get('idempotency-key'), IDEMPOTENCY_KEY_PATTERN)
    if (uploadToken === null) return galleryJsonError('UPLOAD_TOKEN_REQUIRED', { status: 401 })
    if (idempotencyKey === null) return galleryJsonError('IDEMPOTENCY_REQUIRED', { status: 400 })

    let trustedCloudflareIp: string
    let operationId: string
    try {
      trustedCloudflareIp = canonicalizeTrustedIp(extractTrustedCloudflareIp(request))
      operationId = nextOperationId()
      if (!OPERATION_ID_PATTERN.test(operationId)) throw new TypeError('Invalid operation ID.')
    } catch {
      return galleryJsonError('REQUEST_CONTEXT_UNAVAILABLE', { status: 503 })
    }

    let rawReservation: unknown
    try {
      rawReservation = await dependencies.rateLimit.reserveUploadAttempt({
        trustedCloudflareIpHeader: trustedCloudflareIp,
        submissionId,
        idempotencyKey: operationId,
      })
    } catch {
      return galleryJsonError('RATE_LIMIT_UNAVAILABLE', { status: 503 })
    }
    const reservation = parseExactGalleryRateLimitResponse(rawReservation)
    if (reservation === null) return galleryJsonError('RATE_LIMIT_UNAVAILABLE', { status: 503 })
    if (reservation.status === 'RATE_LIMITED') {
      const retryAfter = safeGalleryRetryAfterSeconds(reservation.retryAfterSeconds)
      if (retryAfter === null) return galleryJsonError('RATE_LIMIT_UNAVAILABLE', { status: 503 })
      return galleryJsonError('RATE_LIMITED', {
        status: 429,
        headers: { 'retry-after': String(retryAfter) },
      })
    }
    if (reservation.status !== 'GRANTED') {
      return galleryJsonError('RATE_LIMIT_UNAVAILABLE', { status: 503 })
    }

    let parsed: Awaited<ReturnType<typeof parseGalleryMultipartUpload>>
    try {
      parsed = await parseGalleryMultipartUpload(request)
    } catch (error) {
      return multipartErrorResponse(error)
    }
    const metadata = parseMetadata(parsed.metadata)
    if (metadata === null) return galleryJsonError('INVALID_METADATA', { status: 400 })

    let imageBytes: ArrayBuffer
    try {
      imageBytes = await parsed.image.arrayBuffer()
    } catch {
      return galleryJsonError('INVALID_IMAGE', { status: 400 })
    }
    let photo: StoredGalleryPhoto
    try {
      photo = await dependencies.service.uploadPhoto({
        submissionId,
        uploadToken,
        idempotencyKey,
        metadata,
        image: {
          bytes: imageBytes,
          declaredMimeType: parsed.image.type.toLowerCase(),
          originalFilename: canonicalImageFilename(parsed.image.type),
        },
      })
    } catch (error) {
      return serviceErrorResponse(error)
    }

    if (!isValidPhotoResult(photo, submissionId)) {
      return galleryJsonError('UPLOAD_FAILED', { status: 503 })
    }
    return galleryJsonSuccess({
      photoId: photo.id,
      status: 'uploading',
      receivedBytes: photo.originalBytes,
    }, { status: 201 })
  }
}

function parseMetadata(value: Readonly<Record<string, unknown>>): GalleryPhotoMetadata | null {
  const keys = Object.keys(value).sort()
  if (keys.length !== 4
    || !['description', 'photographerName', 'stadium', 'takenDate'].every((key, index) => keys[index] === key)
    || typeof value.takenDate !== 'string'
    || !isValidGalleryTakenDate(value.takenDate)
    || typeof value.photographerName !== 'string') return null
  const photographerName = safeTrimmedString(value.photographerName, 100, false)
  const stadium = safeNullableString(value.stadium, 120)
  const description = safeNullableString(value.description, 1_000)
  if (photographerName === null || stadium === undefined || description === undefined) return null
  return { takenDate: value.takenDate, photographerName, stadium, description }
}

function safeNullableString(value: unknown, maximumCharacters: number): string | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  return safeTrimmedString(value, maximumCharacters, false) ?? undefined
}

function safeTrimmedString(value: string, maximumCharacters: number, allowEmpty: boolean): string | null {
  if (!isWellFormedUtf16(value) || /\p{Cc}/u.test(value)) return null
  const trimmed = value.trim()
  const length = [...trimmed].length
  return ((allowEmpty && length === 0) || (length >= 1 && length <= maximumCharacters)) ? trimmed : null
}

function isWellFormedUtf16(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) return false
  }
  return true
}

function parseUploadAuthorization(value: string | null): string | null {
  if (value === null || value.includes(',')) return null
  const match = /^GalleryUpload ([A-Za-z0-9_-]{43})$/u.exec(value)
  return match && UPLOAD_TOKEN_PATTERN.test(match[1] as string) ? match[1] as string : null
}

function parseSingletonHeader(value: string | null, pattern: RegExp): string | null {
  return value !== null && !value.includes(',') && pattern.test(value) ? value : null
}

function parseDeclaredLength(value: string | null): number | null | 'invalid' {
  if (value === null) return null
  if (!/^(?:0|[1-9]\d*)$/u.test(value)) return 'invalid'
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : 'invalid'
}

function isValidMultipartContentType(value: string | null): boolean {
  if (value === null) return false
  const match = /^multipart\/form-data\s*;\s*boundary=(?:"([^"]*)"|([^;\s]+))\s*$/iu.exec(value)
  const boundary = match?.[1] ?? match?.[2]
  return boundary !== undefined
    && boundary.length >= 1
    && boundary.length <= 70
    && MULTIPART_BOUNDARY_PATTERN.test(boundary)
}

function canonicalImageFilename(mimeType: string): string {
  if (mimeType.toLowerCase() === 'image/png') return 'upload.png'
  if (mimeType.toLowerCase() === 'image/webp') return 'upload.webp'
  return 'upload.jpg'
}

function isValidPhotoResult(photo: StoredGalleryPhoto, submissionId: string): boolean {
  return Boolean(photo
    && PHOTO_ID_PATTERN.test(photo.id)
    && photo.submissionId === submissionId
    && photo.source === 'fan'
    && photo.status === 'uploading'
    && Number.isSafeInteger(photo.originalBytes)
    && photo.originalBytes >= 1
    && photo.originalBytes <= GALLERY_IMAGE_MAX_BYTES)
}

function multipartErrorResponse(error: unknown): Response {
  if (error instanceof GalleryBodyReadError) {
    return galleryJsonError(error.code, { status: error.code === 'BODY_TOO_LARGE' ? 413 : 400 })
  }
  if (error instanceof GalleryMultipartError) {
    const status = error.code === 'INVALID_MULTIPART_CONTENT_TYPE' || error.code === 'UNSUPPORTED_IMAGE_TYPE'
      ? 415
      : error.code === 'IMAGE_TOO_LARGE' ? 413 : 400
    return galleryJsonError(error.code, { status })
  }
  return galleryJsonError('INVALID_MULTIPART_BODY', { status: 400 })
}

function serviceErrorResponse(error: unknown): Response {
  if (!(error instanceof GalleryServiceError)) {
    return galleryJsonError('UPLOAD_FAILED', { status: 503 })
  }
  if (error.code === 'UPLOAD_TOKEN_INVALID' || error.code === 'SUBMISSION_NOT_FOUND'
    || error.code === 'WRONG_SUBMISSION_SOURCE' || error.code === 'ADMIN_REQUIRED') {
    return galleryJsonError('UPLOAD_NOT_AUTHORIZED', { status: 403 })
  }
  if (error.code === 'SUBMISSION_NOT_UPLOADABLE' || error.code === 'DRAFT_EXPIRED') {
    return galleryJsonError('SUBMISSION_NOT_UPLOADABLE', { status: 409 })
  }
  if (error.code === 'IDEMPOTENCY_CONFLICT') {
    return galleryJsonError('IDEMPOTENCY_CONFLICT', { status: 409 })
  }
  if (error.code === 'INVALID_METADATA') return galleryJsonError('INVALID_METADATA', { status: 400 })
  if (['INVALID_FILE_SIZE', 'FILE_TOO_LARGE'].includes(error.code)) {
    return galleryJsonError('IMAGE_TOO_LARGE', { status: 413 })
  }
  if (['UNSUPPORTED_MEDIA_TYPE', 'ANIMATED_WEBP_NOT_ALLOWED', 'IMAGE_CONTENT_MISMATCH'].includes(error.code)) {
    return galleryJsonError('INVALID_IMAGE', { status: 422 })
  }
  if (error.code === 'IMAGE_VALIDATION_FAILED') {
    return galleryJsonError('IMAGE_VALIDATION_UNAVAILABLE', { status: 503 })
  }
  if (error.code === 'SUBMISSION_CONFLICT') {
    return galleryJsonError('UPLOAD_FAILED', { status: 503 })
  }
  if (error.code === 'PHOTO_RECORD_FAILED') {
    return galleryJsonError('UPLOAD_PERSISTENCE_FAILED', { status: 503 })
  }
  return galleryJsonError('UPLOAD_FAILED', { status: 503 })
}
