import {
  GALLERY_RATE_LIMIT_PROTOCOL_VERSION,
  parseGalleryRateLimitRequest,
  type GalleryRateLimitAction,
  type GalleryRateLimitRequest,
  type GalleryRateLimitResponse,
} from '../../../gallery-rate-limit-worker/src/protocol.ts'
import type { GalleryRateLimitDurableObject } from '../../../gallery-rate-limit-worker/src/galleryRateLimitDurableObject.ts'

const FINGERPRINT = /^[0-9a-f]{64}$/u
const MAX_TIMEOUT_MS = 60_000

type GalleryRateLimitNamespace = Pick<
  DurableObjectNamespace<GalleryRateLimitDurableObject>,
  'getByName'
>

export interface GalleryRateLimitClientRequest {
  readonly fingerprint: string
  // This value must already have been derived by trusted server-side
  // composition. It is never sourced directly from an HTTP request here.
  readonly reservationId: string
}

export interface GalleryRateLimitClientOptions {
  // No production timeout is approved. Every composition root must inject an
  // explicitly reviewed value rather than inheriting a hidden default.
  readonly timeoutMs: number
}

export class GalleryRateLimitClient {
  readonly #namespace: GalleryRateLimitNamespace
  readonly #timeoutMs: number

  constructor(namespace: GalleryRateLimitNamespace, options: Readonly<GalleryRateLimitClientOptions>) {
    if (!namespace || typeof namespace.getByName !== 'function'
      || !Number.isSafeInteger(options?.timeoutMs)
      || options.timeoutMs < 1
      || options.timeoutMs > MAX_TIMEOUT_MS) {
      throw new TypeError('Gallery rate limit client configuration is invalid.')
    }
    this.#namespace = namespace
    this.#timeoutMs = options.timeoutMs
  }

  reserveCreateDraft(request: Readonly<GalleryRateLimitClientRequest>): Promise<GalleryRateLimitResponse> {
    return this.#reserve('create-draft', request)
  }

  reserveUploadAttempt(request: Readonly<GalleryRateLimitClientRequest>): Promise<GalleryRateLimitResponse> {
    return this.#reserve('upload-attempt', request)
  }

  reserveFinalizeAttempt(request: Readonly<GalleryRateLimitClientRequest>): Promise<GalleryRateLimitResponse> {
    return this.#reserve('finalize-attempt', request)
  }

  async #reserve(
    action: GalleryRateLimitAction,
    request: Readonly<GalleryRateLimitClientRequest>,
  ): Promise<GalleryRateLimitResponse> {
    try {
      if (!request || !FINGERPRINT.test(request.fingerprint)) return unavailable()
      const protocolRequest = parseGalleryRateLimitRequest({
        protocolVersion: GALLERY_RATE_LIMIT_PROTOCOL_VERSION,
        action,
        reservationId: request.reservationId,
      })
      const objectName = `gallery-rate-limit:v1:${action}:${request.fingerprint}`
      const stub = this.#namespace.getByName(objectName)
      const response = await withTimeout(
        invokeFixedAction(stub, action, protocolRequest),
        this.#timeoutMs,
      )
      return parseExactResponse(response, protocolRequest.reservationId)
    } catch {
      // A timeout does not prove that the remote transaction was rolled back.
      // Callers may retry later with the same reservation ID; this client never
      // retries automatically or switches Durable Object identity.
      return unavailable()
    }
  }
}

function invokeFixedAction(
  stub: DurableObjectStub<GalleryRateLimitDurableObject>,
  action: GalleryRateLimitAction,
  request: GalleryRateLimitRequest,
): Promise<unknown> {
  if (action === 'create-draft') return Promise.resolve(stub.reserveCreateDraft(request))
  if (action === 'upload-attempt') return Promise.resolve(stub.reserveUploadAttempt(request))
  return Promise.resolve(stub.reserveFinalizeAttempt(request))
}

function parseExactResponse(value: unknown, reservationId: string): GalleryRateLimitResponse {
  if (!isRecord(value)
    || value.protocolVersion !== GALLERY_RATE_LIMIT_PROTOCOL_VERSION
    || typeof value.status !== 'string') return unavailable()

  if (value.status === 'GRANTED') {
    if (!hasExactKeys(value, ['protocolVersion', 'status', 'reservationId'])
      || value.reservationId !== reservationId) return unavailable()
    return {
      protocolVersion: GALLERY_RATE_LIMIT_PROTOCOL_VERSION,
      status: 'GRANTED',
      reservationId,
    }
  }

  if (value.status === 'RATE_LIMITED') {
    if (!hasExactKeys(value, [
      'protocolVersion', 'status', 'reservationId', 'retryAfterSeconds', 'blockedWindows',
    ])
      || value.reservationId !== reservationId
      || !Number.isSafeInteger(value.retryAfterSeconds)
      || (value.retryAfterSeconds as number) < 1
      || !isBlockedWindows(value.blockedWindows)) return unavailable()
    return {
      protocolVersion: GALLERY_RATE_LIMIT_PROTOCOL_VERSION,
      status: 'RATE_LIMITED',
      reservationId,
      retryAfterSeconds: value.retryAfterSeconds as number,
      blockedWindows: [...value.blockedWindows],
    }
  }

  if (value.status === 'DB_FAILURE') {
    if (!hasExactKeys(value, ['protocolVersion', 'status', 'code'])
      || value.code !== 'RATE_LIMIT_UNAVAILABLE') return unavailable()
    return unavailable()
  }
  return unavailable()
}

function isBlockedWindows(value: unknown): value is readonly ('short' | 'long')[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) return false
  if (value.some((item) => item !== 'short' && item !== 'long')) return false
  return new Set(value).size === value.length
}

function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Gallery rate limit RPC timed out.')), timeoutMs)
  })
  return Promise.race([operation, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

function unavailable(): GalleryRateLimitResponse {
  return {
    protocolVersion: GALLERY_RATE_LIMIT_PROTOCOL_VERSION,
    status: 'DB_FAILURE',
    code: 'RATE_LIMIT_UNAVAILABLE',
  }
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
