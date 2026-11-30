import type { GalleryRateLimitResponse } from '../../../gallery-rate-limit-worker/src/protocol.ts'
import { isGalleryRuntimeEnvironment, type GalleryPreviewEnv } from './env.ts'
import { createGalleryClientFingerprint } from './galleryClientFingerprint.ts'
import { GalleryRateLimitClient } from './galleryRateLimitClient.ts'
import { createGalleryRateLimitReservationId } from './galleryRateLimitReservation.ts'

const SECRET_MIN_LENGTH = 32
const SECRET_MAX_LENGTH = 256

export interface GalleryRateLimitCreateDraftInput {
  readonly trustedCloudflareIpHeader: string | null | undefined
  readonly idempotencyKey: string
}

export interface GalleryRateLimitSubmissionInput extends GalleryRateLimitCreateDraftInput {
  readonly submissionId: string
}

export interface GalleryRateLimitComposition {
  reserveCreateDraft(input: Readonly<GalleryRateLimitCreateDraftInput>): Promise<GalleryRateLimitResponse>
  reserveUploadAttempt(input: Readonly<GalleryRateLimitSubmissionInput>): Promise<GalleryRateLimitResponse>
  reserveFinalizeAttempt(input: Readonly<GalleryRateLimitSubmissionInput>): Promise<GalleryRateLimitResponse>
}

export function createGalleryRateLimitComposition(
  env: Readonly<GalleryPreviewEnv> | null | undefined,
  options: Readonly<{ timeoutMs: number }>,
): GalleryRateLimitComposition {
  if (!hasTrustedEnvironment(env)) return unavailableComposition()
  let client: GalleryRateLimitClient
  try {
    client = new GalleryRateLimitClient(env.GALLERY_RATE_LIMITER, options)
  } catch {
    return unavailableComposition()
  }

  const reserve = async (
    action: 'create-draft' | 'upload-attempt' | 'finalize-attempt',
    input: Readonly<GalleryRateLimitCreateDraftInput | GalleryRateLimitSubmissionInput>,
  ): Promise<GalleryRateLimitResponse> => {
    try {
      if (!hasExactInput(action, input)) return unavailable()
      const fingerprint = await createGalleryClientFingerprint({
        trustedCloudflareIpHeader: input.trustedCloudflareIpHeader,
        secret: env.GALLERY_RATE_LIMIT_FINGERPRINT_SECRET,
      })
      const reservationId = await createGalleryRateLimitReservationId(action === 'create-draft'
        ? {
            action,
            fingerprint,
            idempotencyKey: input.idempotencyKey,
            secret: env.GALLERY_RATE_LIMIT_FINGERPRINT_SECRET,
          }
        : {
            action,
            fingerprint,
            submissionId: (input as GalleryRateLimitSubmissionInput).submissionId,
            idempotencyKey: input.idempotencyKey,
            secret: env.GALLERY_RATE_LIMIT_FINGERPRINT_SECRET,
          })
      const request = { fingerprint, reservationId }
      if (action === 'create-draft') return client.reserveCreateDraft(request)
      if (action === 'upload-attempt') return client.reserveUploadAttempt(request)
      return client.reserveFinalizeAttempt(request)
    } catch {
      return unavailable()
    }
  }

  return Object.freeze({
    reserveCreateDraft: (input: Readonly<GalleryRateLimitCreateDraftInput>) => reserve('create-draft', input),
    reserveUploadAttempt: (input: Readonly<GalleryRateLimitSubmissionInput>) => reserve('upload-attempt', input),
    reserveFinalizeAttempt: (input: Readonly<GalleryRateLimitSubmissionInput>) => reserve('finalize-attempt', input),
  })
}

function hasTrustedEnvironment(env: Readonly<GalleryPreviewEnv> | null | undefined): env is GalleryPreviewEnv {
  return Boolean(env
    && isGalleryRuntimeEnvironment(env.GALLERY_ENVIRONMENT)
    && env.GALLERY_RATE_LIMITER
    && typeof env.GALLERY_RATE_LIMITER.getByName === 'function'
    && typeof env.GALLERY_RATE_LIMIT_FINGERPRINT_SECRET === 'string'
    && env.GALLERY_RATE_LIMIT_FINGERPRINT_SECRET.length >= SECRET_MIN_LENGTH
    && env.GALLERY_RATE_LIMIT_FINGERPRINT_SECRET.length <= SECRET_MAX_LENGTH
    && /^[\x21-\x7e]+$/u.test(env.GALLERY_RATE_LIMIT_FINGERPRINT_SECRET))
}

function hasExactInput(
  action: 'create-draft' | 'upload-attempt' | 'finalize-attempt',
  input: Readonly<GalleryRateLimitCreateDraftInput | GalleryRateLimitSubmissionInput>,
): boolean {
  if (!input || typeof input !== 'object') return false
  const expected = action === 'create-draft'
    ? ['idempotencyKey', 'trustedCloudflareIpHeader']
    : ['idempotencyKey', 'submissionId', 'trustedCloudflareIpHeader']
  const actual = Object.keys(input).sort()
  return actual.length === expected.length
    && actual.every((key, index) => key === expected[index])
}

function unavailableComposition(): GalleryRateLimitComposition {
  return Object.freeze({
    reserveCreateDraft: async () => unavailable(),
    reserveUploadAttempt: async () => unavailable(),
    reserveFinalizeAttempt: async () => unavailable(),
  })
}

function unavailable(): GalleryRateLimitResponse {
  return { protocolVersion: '1', status: 'DB_FAILURE', code: 'RATE_LIMIT_UNAVAILABLE' }
}
