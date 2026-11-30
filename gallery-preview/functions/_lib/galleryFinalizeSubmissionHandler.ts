import type { GalleryService } from '../../../src/gallery/service.ts'
import { GalleryServiceError, type StoredGallerySubmission } from '../../../src/gallery/serviceTypes.ts'
import { evaluateGalleryAnonymousApiGate, type GalleryAnonymousApiEnvironment } from './galleryApiGate.ts'
import { canonicalizeTrustedIp } from './galleryClientFingerprint.ts'
import { hasVerifiedEmptyRequestBody } from './galleryEmptyRequestBody.ts'
import { galleryJsonError, galleryJsonSuccess } from './galleryHttp.ts'
import type { GalleryRateLimitComposition } from './galleryRateLimitComposition.ts'
import {
  parseExactGalleryRateLimitResponse,
  safeGalleryRetryAfterSeconds,
} from './galleryRateLimitResponseParser.ts'

const FINALIZE_PATH_PATTERN = /^\/api\/gallery\/submissions\/(submission_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/finalize$/u
const UPLOAD_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u
const OPERATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const CANONICAL_TIMESTAMP_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/u

export interface GalleryFinalizeSubmissionHandlerDependencies {
  readonly environment: Readonly<GalleryAnonymousApiEnvironment>
  readonly rateLimit: Pick<GalleryRateLimitComposition, 'reserveFinalizeAttempt'>
  readonly service: Pick<GalleryService, 'finalizeFanSubmission'>
  readonly extractTrustedCloudflareIp?: (request: Request) => string | null | undefined
  readonly nextOperationId?: () => string
}

export type GalleryFinalizeSubmissionHandler = (request: Request) => Promise<Response>

export function createGalleryFinalizeSubmissionHandler(
  dependencies: Readonly<GalleryFinalizeSubmissionHandlerDependencies>,
): GalleryFinalizeSubmissionHandler {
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

    const url = new URL(request.url)
    const match = FINALIZE_PATH_PATTERN.exec(url.pathname)
    if (!match || url.search !== '') return galleryJsonError('INVALID_REQUEST', { status: 400 })
    if (!await hasVerifiedEmptyRequestBody(request)) return galleryJsonError('INVALID_REQUEST', { status: 400 })
    if (request.headers.has('idempotency-key')) {
      return galleryJsonError('INVALID_REQUEST', { status: 400 })
    }

    const submissionId = match[1] as string
    const uploadToken = parseUploadAuthorization(request.headers.get('authorization'))
    if (uploadToken === null) return galleryJsonError('UPLOAD_TOKEN_REQUIRED', { status: 401 })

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
      rawReservation = await dependencies.rateLimit.reserveFinalizeAttempt({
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

    let submission: StoredGallerySubmission
    try {
      submission = await dependencies.service.finalizeFanSubmission(submissionId, uploadToken)
    } catch (error) {
      return serviceErrorResponse(error)
    }
    if (!isValidFinalizeResult(submission, submissionId)) {
      return galleryJsonError('FINALIZE_FAILED', { status: 503 })
    }
    return galleryJsonSuccess({
      submissionId: submission.id,
      status: 'pending',
      acceptedPhotoCount: submission.photoCount,
    })
  }
}

function parseUploadAuthorization(value: string | null): string | null {
  if (value === null || value.includes(',')) return null
  const match = /^GalleryUpload ([A-Za-z0-9_-]{43})$/u.exec(value)
  return match && UPLOAD_TOKEN_PATTERN.test(match[1] as string) ? match[1] as string : null
}

function isValidFinalizeResult(submission: StoredGallerySubmission, submissionId: string): boolean {
  return Boolean(submission
    && submission.id === submissionId
    && submission.source === 'fan'
    && submission.status === 'pending'
    && Number.isSafeInteger(submission.photoCount)
    && submission.photoCount >= 1
    && submission.photoCount <= 10
    && submission.expectedPhotoCount === submission.photoCount
    && isCanonicalTimestamp(submission.finalizedAt)
    && submission.uploadTokenConsumedAt === submission.finalizedAt)
}

function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !CANONICAL_TIMESTAMP_PATTERN.test(value)) return false
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value
}

function serviceErrorResponse(error: unknown): Response {
  if (!(error instanceof GalleryServiceError)) {
    return galleryJsonError('FINALIZE_FAILED', { status: 503 })
  }
  if (['UPLOAD_TOKEN_INVALID', 'SUBMISSION_NOT_FOUND', 'WRONG_SUBMISSION_SOURCE', 'ADMIN_REQUIRED'].includes(error.code)) {
    return galleryJsonError('FINALIZE_NOT_AUTHORIZED', { status: 403 })
  }
  if (error.code === 'PHOTO_COUNT_MISMATCH') {
    return galleryJsonError('FINALIZE_NOT_READY', { status: 409 })
  }
  if (error.code === 'FINALIZE_CONFLICT') {
    return galleryJsonError('FINALIZE_CONFLICT', { status: 409 })
  }
  return galleryJsonError('FINALIZE_FAILED', { status: 503 })
}
