const SUBMISSIONS_PATH = '/api/gallery/submissions'
const SUBMISSION_ID = /^submission_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const PHOTO_ID = /^photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const UPLOAD_TOKEN = /^[A-Za-z0-9_-]{43}$/u
const IDEMPOTENCY_KEY = /^upload_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/u
const MAX_FILE_BYTES = 10 * 1024 * 1024

export type GallerySubmitApiPhase = 'draft' | 'upload' | 'finalize'
export type GallerySubmitApiErrorKind = 'REJECTED' | 'OUTCOME_UNKNOWN' | 'INVALID_RESPONSE'

export class GallerySubmitApiError extends Error {
  readonly phase: GallerySubmitApiPhase
  readonly kind: GallerySubmitApiErrorKind

  constructor(phase: GallerySubmitApiPhase, kind: GallerySubmitApiErrorKind, options?: { cause?: unknown }) {
    super(`${phase}:${kind}`, options)
    this.name = 'GallerySubmitApiError'
    this.phase = phase
    this.kind = kind
  }
}

export interface GalleryDraftSession {
  readonly submissionId: string
  readonly uploadToken: string
  readonly uploadTokenExpiresAt: string
  readonly draftExpiresAt: string
}

export interface GalleryPhotoUploadMetadata {
  readonly takenDate: string
  readonly photographerName: string
  readonly stadium: string | null
  readonly description: string | null
}

export interface GalleryPhotoUploadResult {
  readonly photoId: string
  readonly receivedBytes: number
}

export interface GalleryFinalizeResult {
  readonly submissionId: string
  readonly acceptedPhotoCount: number
}

export async function createGallerySubmissionDraft(
  input: Readonly<{ photoCount: number; turnstileToken: string; uploaderNickname?: string }>,
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<GalleryDraftSession> {
  const body = {
    source: 'fan',
    photoCount: input.photoCount,
    ...(input.uploaderNickname === undefined ? {} : { uploaderNickname: input.uploaderNickname }),
    turnstileToken: input.turnstileToken,
  }
  const response = await safeFetch('draft', SUBMISSIONS_PATH, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  }, request)
  await requireSuccess(response, 'draft')
  const payload = await safeJson(response, 'draft')
  if (!isExactObject(payload, ['data']) || !isExactObject(payload.data, [
    'draftExpiresAt', 'maxFileBytes', 'submissionId', 'uploadMode',
    'uploadToken', 'uploadTokenExpiresAt',
  ]) || typeof payload.data.submissionId !== 'string' || !SUBMISSION_ID.test(payload.data.submissionId)
    || typeof payload.data.uploadToken !== 'string' || !UPLOAD_TOKEN.test(payload.data.uploadToken)
    || typeof payload.data.uploadTokenExpiresAt !== 'string' || !isTimestamp(payload.data.uploadTokenExpiresAt)
    || typeof payload.data.draftExpiresAt !== 'string' || !isTimestamp(payload.data.draftExpiresAt)
    || payload.data.uploadMode !== 'one-photo-per-request'
    || payload.data.maxFileBytes !== MAX_FILE_BYTES) {
    throw new GallerySubmitApiError('draft', 'INVALID_RESPONSE')
  }
  return Object.freeze({
    submissionId: payload.data.submissionId,
    uploadToken: payload.data.uploadToken,
    uploadTokenExpiresAt: payload.data.uploadTokenExpiresAt,
    draftExpiresAt: payload.data.draftExpiresAt,
  })
}

export async function uploadGallerySubmissionPhoto(
  session: Readonly<Pick<GalleryDraftSession, 'submissionId' | 'uploadToken'>>,
  input: Readonly<{
    file: File
    metadata: GalleryPhotoUploadMetadata
    idempotencyKey: string
  }>,
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<GalleryPhotoUploadResult> {
  assertSession(session, 'upload')
  if (!IDEMPOTENCY_KEY.test(input.idempotencyKey)) throw new GallerySubmitApiError('upload', 'REJECTED')
  const form = new FormData()
  form.set('metadata', JSON.stringify(input.metadata))
  form.set('image', input.file)
  const response = await safeFetch('upload', `${SUBMISSIONS_PATH}/${session.submissionId}/photos`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      authorization: `GalleryUpload ${session.uploadToken}`,
      'idempotency-key': input.idempotencyKey,
    },
    body: form,
    signal,
  }, request)
  await requireSuccess(response, 'upload')
  const payload = await safeJson(response, 'upload')
  if (!isExactObject(payload, ['data']) || !isExactObject(payload.data, ['photoId', 'receivedBytes', 'status'])
    || typeof payload.data.photoId !== 'string' || !PHOTO_ID.test(payload.data.photoId)
    || payload.data.status !== 'uploading'
    || !Number.isSafeInteger(payload.data.receivedBytes)
    || (payload.data.receivedBytes as number) < 1
    || (payload.data.receivedBytes as number) > MAX_FILE_BYTES) {
    throw new GallerySubmitApiError('upload', 'INVALID_RESPONSE')
  }
  return Object.freeze({
    photoId: payload.data.photoId,
    receivedBytes: payload.data.receivedBytes as number,
  })
}

export async function finalizeGallerySubmission(
  session: Readonly<Pick<GalleryDraftSession, 'submissionId' | 'uploadToken'>>,
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<GalleryFinalizeResult> {
  assertSession(session, 'finalize')
  const response = await safeFetch('finalize', `${SUBMISSIONS_PATH}/${session.submissionId}/finalize`, {
    method: 'POST',
    headers: { accept: 'application/json', authorization: `GalleryUpload ${session.uploadToken}` },
    signal,
  }, request)
  await requireSuccess(response, 'finalize')
  const payload = await safeJson(response, 'finalize')
  if (!isExactObject(payload, ['data']) || !isExactObject(payload.data, [
    'acceptedPhotoCount', 'status', 'submissionId',
  ]) || payload.data.submissionId !== session.submissionId || payload.data.status !== 'pending'
    || !Number.isSafeInteger(payload.data.acceptedPhotoCount)
    || (payload.data.acceptedPhotoCount as number) < 1
    || (payload.data.acceptedPhotoCount as number) > 10) {
    throw new GallerySubmitApiError('finalize', 'INVALID_RESPONSE')
  }
  return Object.freeze({
    submissionId: payload.data.submissionId,
    acceptedPhotoCount: payload.data.acceptedPhotoCount as number,
  })
}

export function createGalleryUploadIdempotencyKey(): string {
  return `upload_${crypto.randomUUID()}`
}

function assertSession(
  session: Readonly<Pick<GalleryDraftSession, 'submissionId' | 'uploadToken'>>,
  phase: GallerySubmitApiPhase,
): void {
  if (!SUBMISSION_ID.test(session.submissionId) || !UPLOAD_TOKEN.test(session.uploadToken)) {
    throw new GallerySubmitApiError(phase, 'REJECTED')
  }
}

async function safeFetch(
  phase: GallerySubmitApiPhase,
  url: string,
  init: RequestInit,
  request: typeof fetch,
): Promise<Response> {
  try {
    return await request(url, init)
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause
    throw new GallerySubmitApiError(phase, 'OUTCOME_UNKNOWN', { cause })
  }
}

async function requireSuccess(response: Response, phase: GallerySubmitApiPhase): Promise<void> {
  if (response.ok) return
  if (response.status >= 500) throw new GallerySubmitApiError(phase, 'OUTCOME_UNKNOWN')
  throw new GallerySubmitApiError(phase, 'REJECTED')
}

async function safeJson(response: Response, phase: GallerySubmitApiPhase): Promise<unknown> {
  try {
    return await response.json()
  } catch (cause) {
    throw new GallerySubmitApiError(phase, 'INVALID_RESPONSE', { cause })
  }
}

function isExactObject(value: unknown, expected: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value).sort()
  const sorted = [...expected].sort()
  return keys.length === sorted.length && keys.every((key, index) => key === sorted[index])
}

function isTimestamp(value: string): boolean {
  const milliseconds = Date.parse(value)
  return UTC_MILLISECONDS.test(value) && Number.isFinite(milliseconds)
    && new Date(milliseconds).toISOString() === value
}

export function isGallerySubmitCalendarDate(value: string): boolean {
  const milliseconds = Date.parse(`${value}T00:00:00.000Z`)
  return CALENDAR_DATE.test(value) && Number.isFinite(milliseconds)
    && new Date(milliseconds).toISOString().slice(0, 10) === value
}
