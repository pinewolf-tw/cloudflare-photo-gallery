export const TURNSTILE_SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
export const GALLERY_TURNSTILE_TOKEN_MAX_LENGTH = 2_048

const DEFAULT_TIMEOUT_MS = 5_000
const MAX_RESPONSE_BYTES = 16 * 1024
const SITEVERIFY_IDEMPOTENCY_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

export interface GalleryTurnstileVerificationRequest {
  readonly token: string | null | undefined
  readonly secretKey: string | null | undefined
  readonly expectedHostname: string
  readonly expectedAction: string
  readonly fetcher: typeof fetch
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly siteverifyIdempotencyKey?: string
  readonly reportDiagnostic?: (category: GalleryTurnstileDiagnosticCategory) => void
}

export interface GalleryTurnstileVerificationResult {
  readonly verified: true
}

export type GalleryTurnstileErrorCode =
  | 'INVALID_CONFIGURATION'
  | 'INVALID_TOKEN'
  | 'VERIFICATION_FAILED'

export type GalleryTurnstileDiagnosticCategory =
  | 'MISSING_SECRET'
  | 'INVALID_ADAPTER_CONFIGURATION'
  | 'SITEVERIFY_FETCH_ERROR'
  | 'SITEVERIFY_TIMEOUT'
  | 'SITEVERIFY_HTTP_ERROR'
  | 'SITEVERIFY_INVALID_RESPONSE'
  | 'SITEVERIFY_REJECTED_TOKEN'
  | 'SITEVERIFY_HOSTNAME_MISMATCH'
  | 'SITEVERIFY_ACTION_MISMATCH'

export class GalleryTurnstileError extends Error {
  readonly code: GalleryTurnstileErrorCode

  constructor(code: GalleryTurnstileErrorCode) {
    super('Gallery Turnstile verification failed.')
    this.name = 'GalleryTurnstileError'
    this.code = code
  }
}

export async function verifyGalleryTurnstile(
  request: Readonly<GalleryTurnstileVerificationRequest>,
): Promise<GalleryTurnstileVerificationResult> {
  const token = request.token
  if (typeof token !== 'string'
    || token.length === 0
    || token.length > GALLERY_TURNSTILE_TOKEN_MAX_LENGTH
    || /[\u0000-\u001f\u007f]/u.test(token)) {
    throw new GalleryTurnstileError('INVALID_TOKEN')
  }
  if (typeof request.secretKey !== 'string' || request.secretKey.length === 0) {
    reportDiagnostic(request, 'MISSING_SECRET')
    throw new GalleryTurnstileError('INVALID_CONFIGURATION')
  }
  if (typeof request.expectedHostname !== 'string' || request.expectedHostname.length === 0
    || typeof request.expectedAction !== 'string' || request.expectedAction.length === 0
    || typeof request.fetcher !== 'function') {
    reportDiagnostic(request, 'INVALID_ADAPTER_CONFIGURATION')
    throw new GalleryTurnstileError('INVALID_CONFIGURATION')
  }
  if (request.siteverifyIdempotencyKey !== undefined
    && !SITEVERIFY_IDEMPOTENCY_KEY_PATTERN.test(request.siteverifyIdempotencyKey)) {
    reportDiagnostic(request, 'INVALID_ADAPTER_CONFIGURATION')
    throw new GalleryTurnstileError('INVALID_CONFIGURATION')
  }

  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    reportDiagnostic(request, 'INVALID_ADAPTER_CONFIGURATION')
    throw new GalleryTurnstileError('INVALID_CONFIGURATION')
  }

  const body = new URLSearchParams({
    secret: request.secretKey,
    response: token,
  })
  if (request.siteverifyIdempotencyKey !== undefined) {
    body.set('idempotency_key', request.siteverifyIdempotencyKey)
  }

  const controller = new AbortController()
  const abortFromCaller = (): void => controller.abort()
  if (request.signal?.aborted) controller.abort()
  else request.signal?.addEventListener('abort', abortFromCaller, { once: true })
  let timeoutExpired = false
  const timer = setTimeout(() => {
    timeoutExpired = true
    controller.abort()
  }, timeoutMs)

  try {
    let response: Response
    try {
      response = await request.fetcher(TURNSTILE_SITEVERIFY_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
        signal: controller.signal,
      })
    } catch {
      reportDiagnostic(request, timeoutExpired ? 'SITEVERIFY_TIMEOUT' : 'SITEVERIFY_FETCH_ERROR')
      throw new GalleryTurnstileError('VERIFICATION_FAILED')
    }
    if (!response.ok) {
      reportDiagnostic(request, 'SITEVERIFY_HTTP_ERROR')
      throw new GalleryTurnstileError('VERIFICATION_FAILED')
    }

    let payload: unknown
    try {
      payload = await readBoundedJson(response, MAX_RESPONSE_BYTES)
    } catch {
      reportDiagnostic(request, 'SITEVERIFY_INVALID_RESPONSE')
      throw new GalleryTurnstileError('VERIFICATION_FAILED')
    }
    if (!isRecord(payload) || typeof payload.success !== 'boolean') {
      reportDiagnostic(request, 'SITEVERIFY_INVALID_RESPONSE')
      throw new GalleryTurnstileError('VERIFICATION_FAILED')
    }
    if (payload.success === false) {
      const category = classifySiteverifyRejection(payload)
      reportDiagnostic(request, category)
      const codes = payload['error-codes']
      const expiredOrUsed = category === 'SITEVERIFY_REJECTED_TOKEN'
        && Array.isArray(codes) && codes.length > 0 && codes.every((code) => code === 'timeout-or-duplicate')
      throw new GalleryTurnstileError(expiredOrUsed ? 'INVALID_TOKEN' : 'VERIFICATION_FAILED')
    }
    if (typeof payload.hostname !== 'string') {
      reportDiagnostic(request, 'SITEVERIFY_INVALID_RESPONSE')
      throw new GalleryTurnstileError('VERIFICATION_FAILED')
    }
    if (payload.hostname !== request.expectedHostname) {
      reportDiagnostic(request, 'SITEVERIFY_HOSTNAME_MISMATCH')
      throw new GalleryTurnstileError('VERIFICATION_FAILED')
    }
    if (typeof payload.action !== 'string') {
      reportDiagnostic(request, 'SITEVERIFY_INVALID_RESPONSE')
      throw new GalleryTurnstileError('VERIFICATION_FAILED')
    }
    if (payload.action !== request.expectedAction) {
      reportDiagnostic(request, 'SITEVERIFY_ACTION_MISMATCH')
      throw new GalleryTurnstileError('VERIFICATION_FAILED')
    }
    return { verified: true }
  } finally {
    clearTimeout(timer)
    request.signal?.removeEventListener('abort', abortFromCaller)
  }
}

function classifySiteverifyRejection(
  payload: Readonly<Record<string, unknown>>,
): GalleryTurnstileDiagnosticCategory {
  const rawCodes = payload['error-codes']
  if (!Array.isArray(rawCodes) || rawCodes.some((code) => typeof code !== 'string')) {
    return 'SITEVERIFY_REJECTED_TOKEN'
  }
  const codes = new Set(rawCodes)
  if (codes.has('missing-input-secret')) return 'MISSING_SECRET'
  if (codes.has('invalid-input-secret') || codes.has('bad-request')) {
    return 'INVALID_ADAPTER_CONFIGURATION'
  }
  if (codes.has('internal-error')) return 'SITEVERIFY_FETCH_ERROR'
  return 'SITEVERIFY_REJECTED_TOKEN'
}

function reportDiagnostic(
  request: Readonly<GalleryTurnstileVerificationRequest>,
  category: GalleryTurnstileDiagnosticCategory,
): void {
  try {
    request.reportDiagnostic?.(category)
  } catch {
    // Observability must never affect the fail-closed verification result.
  }
}

async function readBoundedJson(response: Response, maximumBytes: number): Promise<unknown> {
  if (response.body === null) throw new GalleryTurnstileError('VERIFICATION_FAILED')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const item = await reader.read()
      if (item.done) break
      if (item.value.byteLength > maximumBytes - total) {
        await cancelQuietly(reader)
        throw new GalleryTurnstileError('VERIFICATION_FAILED')
      }
      total += item.value.byteLength
      chunks.push(item.value)
    }
  } catch (error) {
    if (error instanceof GalleryTurnstileError) throw error
    await cancelQuietly(reader)
    throw new GalleryTurnstileError('VERIFICATION_FAILED')
  } finally {
    reader.releaseLock()
  }

  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return JSON.parse(text) as unknown
  } catch {
    throw new GalleryTurnstileError('VERIFICATION_FAILED')
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function cancelQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel()
  } catch {
    // Best effort after the response has already failed closed.
  }
}
