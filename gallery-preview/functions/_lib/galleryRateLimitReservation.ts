import {
  isGalleryRateLimitAction,
  parseGalleryRateLimitRequest,
  type GalleryRateLimitAction,
} from '../../../gallery-rate-limit-worker/src/protocol.ts'
import { parseGalleryIdempotencyKey } from './galleryAuthHeaders.ts'

const RESERVATION_DOMAIN = 'gallery-rate-limit-reservation:v1'
const FINGERPRINT = /^[0-9a-f]{64}$/u
const SUBMISSION_ID = /^submission_[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const SECRET_MIN_LENGTH = 32
const SECRET_MAX_LENGTH = 256

export type GalleryRateLimitReservationInput =
  | Readonly<{
      action: 'create-draft'
      fingerprint: string
      idempotencyKey: string
      secret: string
    }>
  | Readonly<{
      action: 'upload-attempt' | 'finalize-attempt'
      fingerprint: string
      submissionId: string
      idempotencyKey: string
      secret: string
    }>

export async function createGalleryRateLimitReservationId(
  input: GalleryRateLimitReservationInput,
): Promise<string> {
  assertInput(input)
  const operationScope = input.action === 'create-draft'
    ? 'initialize'
    : `submission:${input.submissionId}`
  // Length-prefixing every field keeps the HMAC message unambiguous even if a
  // future reviewed allowlist permits separator characters in a scope.
  const message = encodeFields([
    RESERVATION_DOMAIN,
    input.action,
    input.fingerprint,
    operationScope,
    input.idempotencyKey,
  ])
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(input.secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(message))
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
  const reservationId = `rl.v1.${input.action}.${hex}`
  // Keep this generator mechanically aligned with the existing DO protocol.
  parseGalleryRateLimitRequest({ protocolVersion: '1', action: input.action, reservationId })
  return reservationId
}

function assertInput(input: GalleryRateLimitReservationInput): void {
  if (!input || !isGalleryRateLimitAction(input.action)
    || !FINGERPRINT.test(input.fingerprint)
    || typeof input.secret !== 'string'
    || input.secret.length < SECRET_MIN_LENGTH
    || input.secret.length > SECRET_MAX_LENGTH
    || !/^[\x21-\x7e]+$/u.test(input.secret)) {
    throw new TypeError('Gallery rate limit reservation input is invalid.')
  }
  parseGalleryIdempotencyKey({
    get(name: string): string | null {
      return name.toLowerCase() === 'idempotency-key' ? input.idempotencyKey : null
    },
  })
  const expectedKeys = input.action === 'create-draft'
    ? ['action', 'fingerprint', 'idempotencyKey', 'secret']
    : ['action', 'fingerprint', 'idempotencyKey', 'secret', 'submissionId']
  if (!hasExactKeys(input as unknown as Record<string, unknown>, expectedKeys)
    || (input.action !== 'create-draft' && !SUBMISSION_ID.test(input.submissionId))) {
    throw new TypeError('Gallery rate limit reservation input is invalid.')
  }
}

function encodeFields(fields: readonly string[]): string {
  const encoder = new TextEncoder()
  return fields.map((field) => `${encoder.encode(field).byteLength}:${field}`).join('|')
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort()
  const sortedExpected = [...expected].sort()
  return actual.length === sortedExpected.length
    && actual.every((key, index) => key === sortedExpected[index])
}

export type { GalleryRateLimitAction }
