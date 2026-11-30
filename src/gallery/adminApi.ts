const PENDING_PATH = '/api/admin/gallery/photos'
const APPROVED_PATH = '/api/admin/gallery/photos/approved'
const PROCESSING_FAILED_PATH = '/api/admin/gallery/photos/processing-failed'
const PHOTO_ID = /^photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const SUBMISSION_ID = /^submission_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/u
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u
const CURSOR = /^[A-Za-z0-9_-]{1,256}$/u
const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u

export interface GalleryAdminPendingPhoto {
  readonly photoId: string
  readonly submissionId: string
  readonly status: 'pending'
  readonly takenDate: string
  readonly photographerName: string
  readonly stadium: string | null
  readonly description: string | null
  readonly createdAt: string
  readonly purgeAfter?: string
  readonly cleanupBlocked?: true
}

export interface GalleryAdminPendingPage {
  readonly photos: readonly GalleryAdminPendingPhoto[]
  readonly nextCursor: string | null
}

export interface GalleryAdminApprovedPhoto {
  readonly photoId: string
  readonly status: 'approved'
  readonly takenDate: string
  readonly photographerName: string
  readonly stadium: string | null
  readonly description: string | null
  readonly publishedAt: string
  readonly activeVersion: number
}

export interface GalleryAdminApprovedPage {
  readonly photos: readonly GalleryAdminApprovedPhoto[]
  readonly nextCursor: string | null
}

export interface GalleryAdminApprovedListOptions {
  readonly limit?: number
  readonly cursor?: string | null
  readonly signal?: AbortSignal
}

export interface GalleryAdminProcessingFailedPhoto {
  readonly photoId: string
  readonly status: 'processing_failed'
  readonly takenDate: string
  readonly photographerName: string
  readonly stadium: string | null
  readonly description: string | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly processingErrorCode: string | null
}

export interface GalleryAdminProcessingFailedPage {
  readonly photos: readonly GalleryAdminProcessingFailedPhoto[]
  readonly nextCursor: string | null
}

export interface GalleryAdminProcessingFailedListOptions {
  readonly limit?: number
  readonly cursor?: string | null
  readonly signal?: AbortSignal
}

export type GalleryAdminApiErrorCode =
  | 'UNAUTHORIZED'
  | 'NOT_FOUND'
  | 'STATE_CHANGED'
  | 'PREVIEW_PROCESSING'
  | 'OUTCOME_UNKNOWN'
  | 'INVALID_RESPONSE'

export class GalleryAdminApiError extends Error {
  readonly code: GalleryAdminApiErrorCode

  constructor(code: GalleryAdminApiErrorCode, options?: { cause?: unknown }) {
    super(code, options)
    this.name = 'GalleryAdminApiError'
    this.code = code
  }
}

export async function fetchGalleryAdminPendingPhotos(
  cursor: string | null,
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<GalleryAdminPendingPage> {
  if (cursor !== null && !CURSOR.test(cursor)) throw new GalleryAdminApiError('INVALID_RESPONSE')
  const query = new URLSearchParams({ limit: '20' })
  if (cursor !== null) query.set('cursor', cursor)
  const response = await safeFetch(`${PENDING_PATH}?${query}`, {
    method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' }, signal,
  }, request)
  if (!response.ok) throw statusError(response.status)
  const payload = await safeJson(response)
  if (!isExactObject(payload, ['data']) || !isExactObject(payload.data, ['photos', 'nextCursor'])
    || !Array.isArray(payload.data.photos) || payload.data.photos.length > 20
    || !(payload.data.nextCursor === null
      || (typeof payload.data.nextCursor === 'string' && CURSOR.test(payload.data.nextCursor)))) {
    throw new GalleryAdminApiError('INVALID_RESPONSE')
  }
  return Object.freeze({
    photos: Object.freeze(payload.data.photos.map(parsePendingPhoto)),
    nextCursor: payload.data.nextCursor,
  })
}

export async function fetchGalleryAdminApprovedPhotos(
  options: Readonly<GalleryAdminApprovedListOptions> = {},
  request: typeof fetch = fetch,
): Promise<GalleryAdminApprovedPage> {
  const limit = options.limit ?? 20
  const cursor = options.cursor ?? null
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50
    || (cursor !== null && !CURSOR.test(cursor))) {
    throw new GalleryAdminApiError('INVALID_RESPONSE')
  }
  const query = new URLSearchParams({ limit: String(limit) })
  if (cursor !== null) query.set('cursor', cursor)
  const response = await safeFetch(`${APPROVED_PATH}?${query}`, {
    method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' }, signal: options.signal,
  }, request)
  if (!response.ok) throw statusError(response.status)
  const payload = await safeJson(response)
  if (!isExactObject(payload, ['data']) || !isExactObject(payload.data, ['photos', 'nextCursor'])
    || !Array.isArray(payload.data.photos) || payload.data.photos.length > limit
    || !(payload.data.nextCursor === null
      || (typeof payload.data.nextCursor === 'string' && CURSOR.test(payload.data.nextCursor)))) {
    throw new GalleryAdminApiError('INVALID_RESPONSE')
  }
  return Object.freeze({
    photos: Object.freeze(payload.data.photos.map(parseApprovedPhoto)),
    nextCursor: payload.data.nextCursor,
  })
}

export async function fetchGalleryAdminProcessingFailedPhotos(
  options: Readonly<GalleryAdminProcessingFailedListOptions> = {},
  request: typeof fetch = fetch,
): Promise<GalleryAdminProcessingFailedPage> {
  const limit = options.limit ?? 20
  const cursor = options.cursor ?? null
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50
    || (cursor !== null && !CURSOR.test(cursor))) {
    throw new GalleryAdminApiError('INVALID_RESPONSE')
  }
  const query = new URLSearchParams({ limit: String(limit) })
  if (cursor !== null) query.set('cursor', cursor)
  const response = await safeFetch(`${PROCESSING_FAILED_PATH}?${query}`, {
    method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' }, signal: options.signal,
  }, request)
  if (!response.ok) throw statusError(response.status)
  const payload = await safeJson(response)
  if (!isExactObject(payload, ['data']) || !isExactObject(payload.data, ['photos', 'nextCursor'])
    || !Array.isArray(payload.data.photos) || payload.data.photos.length > limit
    || !(payload.data.nextCursor === null
      || (typeof payload.data.nextCursor === 'string' && CURSOR.test(payload.data.nextCursor)))) {
    throw new GalleryAdminApiError('INVALID_RESPONSE')
  }
  return Object.freeze({
    photos: Object.freeze(payload.data.photos.map(parseProcessingFailedPhoto)),
    nextCursor: payload.data.nextCursor,
  })
}

export async function fetchGalleryAdminPreview(
  photoId: string,
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<Blob | null> {
  assertPhotoId(photoId)
  const response = await safeFetch(`${PENDING_PATH}/${photoId}/preview`, {
    method: 'GET', credentials: 'same-origin', headers: { accept: 'image/webp' }, signal,
  }, request)
  if (response.status === 404) return null
  if (!response.ok) throw statusError(response.status)
  if ((response.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() !== 'image/webp') {
    throw new GalleryAdminApiError('INVALID_RESPONSE')
  }
  const blob = await response.blob()
  if (blob.size < 12 || blob.type !== 'image/webp') throw new GalleryAdminApiError('INVALID_RESPONSE')
  return blob
}

export async function generateGalleryAdminPreview(
  photoId: string,
  request: typeof fetch = fetch,
): Promise<void> {
  assertPhotoId(photoId)
  const response = await safeFetch(`${PENDING_PATH}/${photoId}/preview/generate`, {
    method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json' },
  }, request)
  if (response.status === 409) {
    const payload = await response.json().catch(() => null)
    if (isExactObject(payload, ['error']) && isExactObject(payload.error, ['code', 'message'])
      && payload.error.code === 'PREVIEW_PROCESSING' && typeof payload.error.message === 'string') {
      throw new GalleryAdminApiError('PREVIEW_PROCESSING')
    }
  }
  if (!response.ok) throw statusError(response.status)
  const payload = await safeJson(response)
  if (!isExactObject(payload, ['data']) || !isExactObject(payload.data, ['status'])
    || payload.data.status !== 'ready') throw new GalleryAdminApiError('INVALID_RESPONSE')
}

export async function reviewGalleryAdminPhoto(
  photoId: string,
  decision: 'approve' | 'reject',
  request: typeof fetch = fetch,
): Promise<void> {
  assertPhotoId(photoId)
  const idempotencyKey = `ui_${crypto.randomUUID()}`
  const response = await safeFetch(`${PENDING_PATH}/${photoId}/${decision}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ idempotencyKey }),
  }, request)
  if (!response.ok) throw statusError(response.status)
  const payload = await safeJson(response)
  if (!isExactObject(payload, ['data']) || !isValidReviewResult(payload.data, photoId, decision)) {
    throw new GalleryAdminApiError('INVALID_RESPONSE')
  }
}

export async function hideGalleryAdminPhoto(
  photoId: string,
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<void> {
  assertPhotoId(photoId)
  const idempotencyKey = `ui_${crypto.randomUUID()}`
  const response = await safeFetch(`${PENDING_PATH}/${photoId}/hide`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ idempotencyKey }),
    signal,
  }, request)
  if (!response.ok) throw statusError(response.status)
  const payload = await safeJson(response)
  if (!isExactObject(payload, ['data'])
    || !isExactObject(payload.data, ['hiddenAt', 'photoId', 'status'])
    || payload.data.photoId !== photoId
    || payload.data.status !== 'hidden'
    || typeof payload.data.hiddenAt !== 'string'
    || !isTimestamp(payload.data.hiddenAt)) {
    throw new GalleryAdminApiError('INVALID_RESPONSE')
  }
}

function isValidReviewResult(value: unknown, photoId: string, decision: 'approve' | 'reject'): boolean {
  if (decision === 'approve') {
    return isExactObject(value, ['activeVersion', 'photoId', 'publishedAt', 'status'])
      && value.photoId === photoId && value.status === 'approved'
      && Number.isSafeInteger(value.activeVersion) && (value.activeVersion as number) > 0
      && typeof value.publishedAt === 'string' && isTimestamp(value.publishedAt)
  }
  return isExactObject(value, ['photoId', 'purgeAfter', 'rejectedAt', 'status'])
    && value.photoId === photoId && value.status === 'rejected'
    && typeof value.rejectedAt === 'string' && isTimestamp(value.rejectedAt)
    && typeof value.purgeAfter === 'string' && isTimestamp(value.purgeAfter)
    && value.purgeAfter > value.rejectedAt
}

function parsePendingPhoto(value: unknown): GalleryAdminPendingPhoto {
  if (!isExactObject(value, [
    'photoId', 'submissionId', 'status', 'takenDate', 'photographerName',
    'stadium', 'description', 'createdAt', ...(value && typeof value === 'object' && 'purgeAfter' in value ? ['purgeAfter'] : []),
    ...(value && typeof value === 'object' && 'cleanupBlocked' in value ? ['cleanupBlocked'] : []),
  ]) || typeof value.photoId !== 'string' || !PHOTO_ID.test(value.photoId)
    || typeof value.submissionId !== 'string' || !SUBMISSION_ID.test(value.submissionId)
    || value.status !== 'pending'
    || typeof value.takenDate !== 'string' || !isCalendarDate(value.takenDate)
    || !isSafeText(value.photographerName, 100)
    || !isNullableSafeText(value.stadium, 120)
    || !isNullableSafeText(value.description, 1_000)
    || typeof value.createdAt !== 'string' || !isTimestamp(value.createdAt)
    || (value.purgeAfter !== undefined && (typeof value.purgeAfter !== 'string' || !isTimestamp(value.purgeAfter)))
    || (value.cleanupBlocked !== undefined && value.cleanupBlocked !== true)) {
    throw new GalleryAdminApiError('INVALID_RESPONSE')
  }
  return Object.freeze({ ...value }) as unknown as GalleryAdminPendingPhoto
}

function parseApprovedPhoto(value: unknown): GalleryAdminApprovedPhoto {
  if (!isExactObject(value, [
    'photoId', 'status', 'takenDate', 'photographerName', 'stadium', 'description',
    'publishedAt', 'activeVersion',
  ]) || typeof value.photoId !== 'string' || !PHOTO_ID.test(value.photoId)
    || value.status !== 'approved'
    || typeof value.takenDate !== 'string' || !isCalendarDate(value.takenDate)
    || !isSafeText(value.photographerName, 100)
    || !isNullableSafeText(value.stadium, 120)
    || !isNullableSafeText(value.description, 1_000)
    || typeof value.publishedAt !== 'string' || !isTimestamp(value.publishedAt)
    || !Number.isSafeInteger(value.activeVersion) || (value.activeVersion as number) < 1) {
    throw new GalleryAdminApiError('INVALID_RESPONSE')
  }
  return Object.freeze({ ...value }) as unknown as GalleryAdminApprovedPhoto
}

function parseProcessingFailedPhoto(value: unknown): GalleryAdminProcessingFailedPhoto {
  if (!isExactObject(value, [
    'photoId', 'status', 'takenDate', 'photographerName', 'stadium', 'description',
    'createdAt', 'updatedAt', 'processingErrorCode',
  ]) || typeof value.photoId !== 'string' || !PHOTO_ID.test(value.photoId)
    || value.status !== 'processing_failed'
    || typeof value.takenDate !== 'string' || !isCalendarDate(value.takenDate)
    || !isSafeText(value.photographerName, 100)
    || !isNullableSafeText(value.stadium, 120)
    || !isNullableSafeText(value.description, 1_000)
    || typeof value.createdAt !== 'string' || !isTimestamp(value.createdAt)
    || typeof value.updatedAt !== 'string' || !isTimestamp(value.updatedAt)
    || value.updatedAt < value.createdAt
    || !(value.processingErrorCode === null
      || (typeof value.processingErrorCode === 'string' && SAFE_ERROR_CODE.test(value.processingErrorCode)))) {
    throw new GalleryAdminApiError('INVALID_RESPONSE')
  }
  return Object.freeze({ ...value }) as unknown as GalleryAdminProcessingFailedPhoto
}

async function safeFetch(url: string, init: RequestInit, request: typeof fetch): Promise<Response> {
  try {
    return await request(url, init)
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause
    throw new GalleryAdminApiError('OUTCOME_UNKNOWN', { cause })
  }
}

async function safeJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch (cause) {
    throw new GalleryAdminApiError('INVALID_RESPONSE', { cause })
  }
}

function statusError(status: number): GalleryAdminApiError {
  if (status === 401 || status === 403) return new GalleryAdminApiError('UNAUTHORIZED')
  if (status === 404) return new GalleryAdminApiError('NOT_FOUND')
  if (status === 409) return new GalleryAdminApiError('STATE_CHANGED')
  return new GalleryAdminApiError('OUTCOME_UNKNOWN')
}

function assertPhotoId(value: string): void {
  if (!PHOTO_ID.test(value)) throw new GalleryAdminApiError('INVALID_RESPONSE')
}

function isExactObject(value: unknown, expected: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value).sort()
  const sorted = [...expected].sort()
  return keys.length === sorted.length && keys.every((key, index) => key === sorted[index])
}

function isSafeText(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value === value.trim() && value.length >= 1
    && value.length <= maximum && !/[\u0000-\u001f\u007f]/u.test(value)
}

function isNullableSafeText(value: unknown, maximum: number): value is string | null {
  return value === null || isSafeText(value, maximum)
}

function isCalendarDate(value: string): boolean {
  const milliseconds = Date.parse(`${value}T00:00:00.000Z`)
  return CALENDAR_DATE.test(value) && Number.isFinite(milliseconds)
    && new Date(milliseconds).toISOString().slice(0, 10) === value
}

function isTimestamp(value: string): boolean {
  const milliseconds = Date.parse(value)
  return UTC_MILLISECONDS.test(value) && Number.isFinite(milliseconds)
    && new Date(milliseconds).toISOString() === value
}
