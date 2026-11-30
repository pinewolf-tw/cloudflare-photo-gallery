export const GALLERY_RATE_LIMIT_PROTOCOL_VERSION = '1' as const

export const GALLERY_RATE_LIMIT_ACTIONS = [
  'create-draft',
  'upload-attempt',
  'finalize-attempt',
] as const

export type GalleryRateLimitAction = (typeof GALLERY_RATE_LIMIT_ACTIONS)[number]

export interface GalleryRateLimitRequest {
  readonly protocolVersion: typeof GALLERY_RATE_LIMIT_PROTOCOL_VERSION
  readonly action: GalleryRateLimitAction
  readonly reservationId: string
}

export type GalleryRateLimitResponse =
  | Readonly<{
      protocolVersion: typeof GALLERY_RATE_LIMIT_PROTOCOL_VERSION
      status: 'GRANTED'
      reservationId: string
    }>
  | Readonly<{
      protocolVersion: typeof GALLERY_RATE_LIMIT_PROTOCOL_VERSION
      status: 'RATE_LIMITED'
      reservationId: string
      retryAfterSeconds: number
      blockedWindows: readonly ('short' | 'long')[]
    }>
  | Readonly<{
      protocolVersion: typeof GALLERY_RATE_LIMIT_PROTOCOL_VERSION
      status: 'DB_FAILURE'
      code: 'RATE_LIMIT_UNAVAILABLE'
    }>

const RESERVATION_ID = /^[A-Za-z0-9_.:-]{16,128}$/

export function parseGalleryRateLimitRequest(value: unknown): GalleryRateLimitRequest {
  if (!isRecord(value) || Object.keys(value).length !== 3
    || value.protocolVersion !== GALLERY_RATE_LIMIT_PROTOCOL_VERSION
    || !isGalleryRateLimitAction(value.action)
    || typeof value.reservationId !== 'string'
    || !RESERVATION_ID.test(value.reservationId)) {
    throw new TypeError('Invalid Gallery rate limit request.')
  }
  return {
    protocolVersion: GALLERY_RATE_LIMIT_PROTOCOL_VERSION,
    action: value.action,
    reservationId: value.reservationId,
  }
}

export function isGalleryRateLimitAction(value: unknown): value is GalleryRateLimitAction {
  return typeof value === 'string'
    && (GALLERY_RATE_LIMIT_ACTIONS as readonly string[]).includes(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
