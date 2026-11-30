import {
  GALLERY_RATE_LIMIT_PROTOCOL_VERSION,
  type GalleryRateLimitResponse,
} from '../../../gallery-rate-limit-worker/src/protocol.ts'

const RATE_LIMIT_RESERVATION_ID_PATTERN = /^[A-Za-z0-9_.:-]{16,128}$/u
const MAX_SAFE_RETRY_AFTER_SECONDS = 86_400

export function parseExactGalleryRateLimitResponse(value: unknown): GalleryRateLimitResponse | null {
  if (!isRecord(value) || value.protocolVersion !== GALLERY_RATE_LIMIT_PROTOCOL_VERSION) return null
  if (value.status === 'GRANTED') {
    if (!hasExactKeys(value, ['protocolVersion', 'status', 'reservationId'])
      || typeof value.reservationId !== 'string'
      || !RATE_LIMIT_RESERVATION_ID_PATTERN.test(value.reservationId)) return null
    return {
      protocolVersion: GALLERY_RATE_LIMIT_PROTOCOL_VERSION,
      status: 'GRANTED',
      reservationId: value.reservationId,
    }
  }
  if (value.status === 'RATE_LIMITED') {
    if (!hasExactKeys(value, [
      'protocolVersion', 'status', 'reservationId', 'retryAfterSeconds', 'blockedWindows',
    ])
      || typeof value.reservationId !== 'string'
      || !RATE_LIMIT_RESERVATION_ID_PATTERN.test(value.reservationId)
      || safeGalleryRetryAfterSeconds(value.retryAfterSeconds) === null
      || !isBlockedWindows(value.blockedWindows)) return null
    return {
      protocolVersion: GALLERY_RATE_LIMIT_PROTOCOL_VERSION,
      status: 'RATE_LIMITED',
      reservationId: value.reservationId,
      retryAfterSeconds: value.retryAfterSeconds as number,
      blockedWindows: [...value.blockedWindows],
    }
  }
  if (value.status === 'DB_FAILURE') {
    if (!hasExactKeys(value, ['protocolVersion', 'status', 'code'])
      || value.code !== 'RATE_LIMIT_UNAVAILABLE') return null
    return {
      protocolVersion: GALLERY_RATE_LIMIT_PROTOCOL_VERSION,
      status: 'DB_FAILURE',
      code: 'RATE_LIMIT_UNAVAILABLE',
    }
  }
  return null
}

export function safeGalleryRetryAfterSeconds(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 1
    && (value as number) <= MAX_SAFE_RETRY_AFTER_SECONDS
    ? value as number
    : null
}

function isBlockedWindows(value: unknown): value is readonly ('short' | 'long')[] {
  return Array.isArray(value)
    && value.length >= 1
    && value.length <= 2
    && value.every((item) => item === 'short' || item === 'long')
    && new Set(value).size === value.length
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort()
  const sortedExpected = [...expected].sort()
  return actual.length === sortedExpected.length
    && actual.every((key, index) => key === sortedExpected[index])
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
