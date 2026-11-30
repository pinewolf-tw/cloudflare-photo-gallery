import { GALLERY_FAN_MAX_PHOTOS, GALLERY_MAX_FILE_BYTES } from '../../../src/gallery/policy.ts'
import type { GalleryDraftResult, GalleryService } from '../../../src/gallery/service.ts'
import { evaluateGalleryAnonymousApiGate, type GalleryAnonymousApiEnvironment } from './galleryApiGate.ts'
import { GalleryBodyReadError } from './galleryBodyReader.ts'
import { canonicalizeTrustedIp } from './galleryClientFingerprint.ts'
import { galleryJsonError, galleryJsonSuccess } from './galleryHttp.ts'
import {
  GALLERY_JSON_BODY_LIMIT_BYTES,
  GalleryJsonParseError,
  parseGalleryJsonObject,
} from './galleryJsonParser.ts'
import type { GalleryRateLimitComposition } from './galleryRateLimitComposition.ts'
import {
  parseExactGalleryRateLimitResponse,
  safeGalleryRetryAfterSeconds,
} from './galleryRateLimitResponseParser.ts'
import {
  GALLERY_TURNSTILE_TOKEN_MAX_LENGTH,
  type GalleryTurnstileVerificationResult,
} from './galleryTurnstile.ts'

const CREATE_DRAFT_ACTION = 'gallery_submit_init'
const OPERATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const SUBMISSION_ID_PATTERN = /^submission_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const UPLOAD_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u
const CANONICAL_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u

export interface GalleryCreateDraftTurnstileInput {
  readonly token: string
  readonly expectedAction: typeof CREATE_DRAFT_ACTION
  readonly expectedHostname: string
  readonly trustedCloudflareIp: string
  readonly siteverifyIdempotencyKey: string
}

export type GalleryCreateDraftTurnstileFailure = 'INVALID' | 'UNAVAILABLE'

export class GalleryCreateDraftTurnstileError extends Error {
  readonly kind: GalleryCreateDraftTurnstileFailure

  constructor(kind: GalleryCreateDraftTurnstileFailure) {
    super('Gallery Create Draft Turnstile verification failed.')
    this.name = 'GalleryCreateDraftTurnstileError'
    this.kind = kind
  }
}

export interface GalleryCreateDraftHandlerDependencies {
  readonly environment: Readonly<GalleryAnonymousApiEnvironment>
  readonly expectedTurnstileHostname: string
  readonly verifyTurnstile: (
    input: Readonly<GalleryCreateDraftTurnstileInput>,
  ) => Promise<GalleryTurnstileVerificationResult>
  readonly rateLimit: Pick<GalleryRateLimitComposition, 'reserveCreateDraft'>
  readonly service: Pick<GalleryService, 'createFanDraft'>
  readonly extractTrustedCloudflareIp?: (request: Request) => string | null | undefined
  readonly nextOperationId?: () => string
}

interface CreateDraftRequest {
  readonly source: 'fan'
  readonly photoCount: number
  readonly uploaderNickname?: string
  readonly turnstileToken: string
}

export type GalleryCreateDraftHandler = (request: Request) => Promise<Response>

export function createGalleryCreateDraftHandler(
  dependencies: Readonly<GalleryCreateDraftHandlerDependencies>,
): GalleryCreateDraftHandler {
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

    let body: Record<string, unknown>
    try {
      body = await parseGalleryJsonObject(request, GALLERY_JSON_BODY_LIMIT_BYTES)
    } catch (error) {
      if (error instanceof GalleryBodyReadError) {
        const status = error.code === 'BODY_TOO_LARGE' ? 413 : 400
        return galleryJsonError(error.code, { status })
      }
      if (error instanceof GalleryJsonParseError) {
        const status = error.code === 'UNSUPPORTED_MEDIA_TYPE' ? 415 : 400
        return galleryJsonError(error.code, { status })
      }
      return galleryJsonError('INVALID_REQUEST', { status: 400 })
    }

    const parsed = parseCreateDraftRequest(body)
    if (parsed === null) return galleryJsonError('INVALID_REQUEST', { status: 400 })

    let trustedCloudflareIp: string
    let operationId: string
    try {
      trustedCloudflareIp = canonicalizeTrustedIp(extractTrustedCloudflareIp(request))
      operationId = nextOperationId()
      if (!OPERATION_ID_PATTERN.test(operationId)) throw new TypeError('Invalid operation ID.')
      if (!isValidHostname(dependencies.expectedTurnstileHostname)) {
        throw new TypeError('Invalid trusted Turnstile hostname.')
      }
    } catch {
      return galleryJsonError('REQUEST_CONTEXT_UNAVAILABLE', { status: 503 })
    }

    try {
      const result = await dependencies.verifyTurnstile({
        token: parsed.turnstileToken,
        expectedAction: CREATE_DRAFT_ACTION,
        expectedHostname: dependencies.expectedTurnstileHostname,
        trustedCloudflareIp,
        siteverifyIdempotencyKey: operationId,
      })
      if (!result || result.verified !== true) throw new GalleryCreateDraftTurnstileError('UNAVAILABLE')
    } catch (error) {
      if (error instanceof GalleryCreateDraftTurnstileError && error.kind === 'INVALID') {
        return galleryJsonError('TURNSTILE_INVALID', { status: 403 })
      }
      return galleryJsonError('TURNSTILE_UNAVAILABLE', { status: 503 })
    }

    let rawReservation: unknown
    try {
      rawReservation = await dependencies.rateLimit.reserveCreateDraft({
        trustedCloudflareIpHeader: trustedCloudflareIp,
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

    let result: GalleryDraftResult
    try {
      result = await dependencies.service.createFanDraft({
        expectedPhotoCount: parsed.photoCount,
        ...(parsed.uploaderNickname === undefined ? {} : { uploaderNickname: parsed.uploaderNickname }),
      })
    } catch {
      return galleryJsonError('CREATE_DRAFT_FAILED', { status: 503 })
    }
    const response = projectCreateDraftResponse(result)
    if (response === null) return galleryJsonError('CREATE_DRAFT_FAILED', { status: 503 })
    return galleryJsonSuccess(response, { status: 201 })
  }
}

function parseCreateDraftRequest(body: Readonly<Record<string, unknown>>): CreateDraftRequest | null {
  const allowed = new Set(['source', 'photoCount', 'uploaderNickname', 'turnstileToken'])
  const keys = Object.keys(body)
  if (keys.some((key) => !allowed.has(key))
    || body.source !== 'fan'
    || !Number.isInteger(body.photoCount)
    || (body.photoCount as number) < 1
    || (body.photoCount as number) > GALLERY_FAN_MAX_PHOTOS
    || typeof body.turnstileToken !== 'string'
    || body.turnstileToken.length < 1
    || body.turnstileToken.length > GALLERY_TURNSTILE_TOKEN_MAX_LENGTH
    || !isSafeBusinessString(body.turnstileToken)) {
    return null
  }
  const nickname = body.uploaderNickname
  if (nickname === undefined) {
    return { source: 'fan', photoCount: body.photoCount as number, turnstileToken: body.turnstileToken }
  }
  if (typeof nickname !== 'string' || !isSafeBusinessString(nickname)) return null
  const trimmed = nickname.trim()
  const length = [...trimmed].length
  if (length < 1 || length > 60) return null
  return {
    source: 'fan',
    photoCount: body.photoCount as number,
    uploaderNickname: trimmed,
    turnstileToken: body.turnstileToken,
  }
}

function isSafeBusinessString(value: string): boolean {
  if (/\p{Cc}/u.test(value)) return false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

function projectCreateDraftResponse(result: GalleryDraftResult): Record<string, unknown> | null {
  const submission = result?.submission
  if (!submission
    || submission.source !== 'fan'
    || submission.status !== 'draft'
    || !SUBMISSION_ID_PATTERN.test(submission.id)
    || !UPLOAD_TOKEN_PATTERN.test(result.uploadToken ?? '')
    || !isCanonicalTimestamp(submission.uploadTokenExpiresAt)
    || !isCanonicalTimestamp(submission.draftExpiresAt)) {
    return null
  }
  return {
    submissionId: submission.id,
    uploadToken: result.uploadToken,
    uploadTokenExpiresAt: submission.uploadTokenExpiresAt,
    draftExpiresAt: submission.draftExpiresAt,
    uploadMode: 'one-photo-per-request',
    maxFileBytes: GALLERY_MAX_FILE_BYTES,
  }
}

function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !CANONICAL_TIMESTAMP_PATTERN.test(value)) return false
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value
}

function isValidHostname(value: unknown): value is string {
  return typeof value === 'string'
    && value.length >= 1
    && value.length <= 253
    && value === value.trim()
    && /^[A-Za-z0-9.-]+$/u.test(value)
    && !value.startsWith('.')
    && !value.endsWith('.')
    && !value.includes('..')
}
