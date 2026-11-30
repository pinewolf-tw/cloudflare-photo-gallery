import {
  isCanonicalGalleryPhotoId,
  isGalleryAdminPreviewReady,
  parseGalleryAdminPreviewMetadataRow,
  type GalleryAdminPreviewMetadataRow,
} from './galleryAdminPreviewModel.ts'

export type GalleryAdminPreviewRepositoryErrorKind =
  | 'DEFINITELY_NOT_COMMITTED'
  | 'AMBIGUOUS_COMMIT'
  | 'DATA_INTEGRITY_FAILURE'
  | 'READ_UNAVAILABLE'

export class GalleryAdminPreviewRepositoryError extends Error {
  readonly kind: GalleryAdminPreviewRepositoryErrorKind
  readonly cause: unknown

  constructor(kind: GalleryAdminPreviewRepositoryErrorKind, cause: unknown = null) {
    super('Gallery admin preview repository operation failed.')
    this.name = 'GalleryAdminPreviewRepositoryError'
    this.kind = kind
    this.cause = cause
  }
}

export interface GalleryAdminPreviewSourceIdentity {
  readonly photoId: string
  readonly photoStatus: 'pending'
  readonly originalObjectKey: string
  readonly originalSha256: string
  readonly originalMimeType: 'image/jpeg' | 'image/png' | 'image/webp'
}

export interface GalleryAdminPreviewAttemptHistory {
  readonly photoId: string
  readonly version: number
  readonly attemptId: string
  readonly exactObjectKey: string
  readonly attemptStatus: 'PROCESSING' | 'READY' | 'FAILED' | 'RETIRED'
  readonly sourceSha256: string | null
  readonly claimedSourceSha256: string
  readonly putOutcome: 'UNKNOWN' | 'STORED' | 'FAILED' | 'AMBIGUOUS'
  readonly createdAt: string
  readonly updatedAt: string
  readonly completedAt: string | null
}

export interface GalleryAdminPreviewCurrentState {
  readonly revision: number
  readonly preview: GalleryAdminPreviewMetadataRow
  readonly history: GalleryAdminPreviewAttemptHistory | null
}

export type GalleryPhotoStatus =
  | 'uploading'
  | 'pending'
  | 'processing'
  | 'approved'
  | 'rejected'
  | 'hidden'
  | 'processing_failed'
  | 'deleting'
  | 'deleted'

export type GetPendingPhotoForPreviewResult =
  | {
    readonly kind: 'FOUND'
    readonly source: GalleryAdminPreviewSourceIdentity
    readonly current: GalleryAdminPreviewCurrentState | null
  }
  | { readonly kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' }

export type GetCurrentPreviewStateResult =
  | {
    readonly kind: 'FOUND'
    readonly photoStatus: GalleryPhotoStatus
    readonly current: GalleryAdminPreviewCurrentState | null
  }
  | { readonly kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' }

export type GetReadyPreviewForAdminResult =
  | {
    readonly kind: 'FOUND'
    readonly revision: number
    readonly preview: GalleryAdminPreviewMetadataRow
  }
  | { readonly kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' }

export type GetPendingPhotoProcessingContextResult =
  | {
      readonly kind: 'FOUND'
      readonly photographerName: string
      readonly preview: Readonly<{
        readonly kind: 'FOUND'
        readonly source: GalleryAdminPreviewSourceIdentity
        readonly current: GalleryAdminPreviewCurrentState
      }>
    }
  | { readonly kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' }

export interface GalleryAdminPreviewReader {
  getPendingPhotoForPreview(photoId: string): Promise<GetPendingPhotoForPreviewResult>
  getCurrentPreviewState(photoId: string): Promise<GetCurrentPreviewStateResult>
  getReadyPreviewForAdmin(photoId: string): Promise<GetReadyPreviewForAdminResult>
}

export interface GalleryAdminPreviewProcessingContextReader {
  getPendingPhotoProcessingContext(photoId: string): Promise<GetPendingPhotoProcessingContextResult>
}

type D1Row = Record<string, unknown>

const CURRENT_COLUMNS = `
  current.photo_id AS current_photo_id,
  current.version AS current_version,
  current.status AS current_status,
  current.attempt_id AS current_attempt_id,
  current.object_key AS current_object_key,
  current.source_sha256 AS current_source_sha256,
  current.claimed_source_sha256 AS current_claimed_source_sha256,
  current.mime_type AS current_mime_type,
  current.byte_length AS current_byte_length,
  current.width AS current_width,
  current.height AS current_height,
  current.error_code AS current_error_code,
  current.revision AS current_revision,
  current.created_at AS current_created_at,
  current.updated_at AS current_updated_at,
  current.completed_at AS current_completed_at
`

const HISTORY_COLUMNS = `
  history.photo_id AS history_photo_id,
  history.version AS history_version,
  history.attempt_id AS history_attempt_id,
  history.exact_object_key AS history_exact_object_key,
  history.attempt_status AS history_attempt_status,
  history.source_sha256 AS history_source_sha256,
  history.claimed_source_sha256 AS history_claimed_source_sha256,
  history.put_outcome AS history_put_outcome,
  history.created_at AS history_created_at,
  history.updated_at AS history_updated_at,
  history.completed_at AS history_completed_at
`

const MATCHING_HISTORY_JOIN = `
  LEFT JOIN gallery_admin_preview_attempts AS history
    ON history.photo_id = current.photo_id
   AND history.version = current.version
   AND history.attempt_id = current.attempt_id
   AND history.exact_object_key = current.object_key
`

const PENDING_PHOTO_SQL = `
  SELECT
    photo.id AS photo_id,
    photo.status AS photo_status,
    photo.original_object_key,
    photo.original_sha256,
    photo.original_mime_type,
    ${CURRENT_COLUMNS},
    ${HISTORY_COLUMNS}
  FROM gallery_photos AS photo
  LEFT JOIN gallery_admin_preview_derivatives AS current
    ON current.photo_id = photo.id
  ${MATCHING_HISTORY_JOIN}
  WHERE photo.id = ?
    AND photo.status = 'pending'
`

const CURRENT_STATE_SQL = `
  SELECT
    photo.id AS photo_id,
    photo.status AS photo_status,
    ${CURRENT_COLUMNS},
    ${HISTORY_COLUMNS}
  FROM gallery_photos AS photo
  LEFT JOIN gallery_admin_preview_derivatives AS current
    ON current.photo_id = photo.id
  ${MATCHING_HISTORY_JOIN}
  WHERE photo.id = ?
`

const READY_ADMIN_SQL = `
  SELECT
    photo.id AS photo_id,
    photo.status AS photo_status,
    ${CURRENT_COLUMNS},
    ${HISTORY_COLUMNS}
  FROM gallery_admin_preview_derivatives AS current
  INNER JOIN gallery_photos AS photo
    ON photo.id = current.photo_id
  INNER JOIN gallery_admin_preview_attempts AS history
    ON history.photo_id = current.photo_id
   AND history.version = current.version
   AND history.attempt_id = current.attempt_id
   AND history.exact_object_key = current.object_key
  WHERE current.photo_id = ?
    AND current.status = 'READY'
    AND photo.status = 'pending'
`

const PENDING_PROCESSING_CONTEXT_SQL = `
  SELECT
    photo.id AS photo_id,
    photo.submission_id AS photo_submission_id,
    photo.status AS photo_status,
    photo.photographer_name,
    photo.original_object_key,
    photo.original_sha256,
    photo.original_mime_type,
    submission.id AS submission_id,
    ${CURRENT_COLUMNS},
    ${HISTORY_COLUMNS}
  FROM gallery_photos AS photo
  INNER JOIN gallery_submissions AS submission
    ON submission.id = photo.submission_id
  INNER JOIN gallery_admin_preview_derivatives AS current
    ON current.photo_id = photo.id
  INNER JOIN gallery_admin_preview_attempts AS history
    ON history.photo_id = current.photo_id
   AND history.version = current.version
   AND history.attempt_id = current.attempt_id
   AND history.exact_object_key = current.object_key
  WHERE photo.id = ?
    AND photo.status = 'pending'
    AND current.status = 'PROCESSING'
    AND current.version = 2
    AND current.revision = 1
    AND history.attempt_status = 'PROCESSING'
    AND history.put_outcome = 'UNKNOWN'
    AND current.claimed_source_sha256 = photo.original_sha256
`

export class GalleryAdminPreviewRepository implements
  GalleryAdminPreviewReader, GalleryAdminPreviewProcessingContextReader {
  private readonly database: D1Database

  constructor(database: D1Database) {
    this.database = database
  }

  async getPendingPhotoForPreview(photoId: string): Promise<GetPendingPhotoForPreviewResult> {
    validatePhotoId(photoId)
    const row = await this.readOne(PENDING_PHOTO_SQL, photoId)
    if (row === null) return { kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' }
    const projected = projectOwnData(row, PENDING_FIELDS)
    const parsedPhotoId = requiredString(projected.photo_id)
    if (parsedPhotoId !== photoId || projected.photo_status !== 'pending') integrity()
    const source = Object.freeze({
      photoId: parsedPhotoId,
      photoStatus: 'pending' as const,
      originalObjectKey: nonEmptyString(projected.original_object_key),
      originalSha256: sha256(projected.original_sha256),
      originalMimeType: originalMimeType(projected.original_mime_type),
    })
    return { kind: 'FOUND', source, current: parseCurrentState(projected, 'pending') }
  }

  async getCurrentPreviewState(photoId: string): Promise<GetCurrentPreviewStateResult> {
    validatePhotoId(photoId)
    const row = await this.readOne(CURRENT_STATE_SQL, photoId)
    if (row === null) return { kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' }
    const projected = projectOwnData(row, STATE_FIELDS)
    const parsedPhotoId = requiredString(projected.photo_id)
    const photoStatus = galleryPhotoStatus(projected.photo_status)
    if (parsedPhotoId !== photoId) integrity()
    return {
      kind: 'FOUND',
      photoStatus,
      current: parseCurrentState(projected, photoStatus, true),
    }
  }

  async getReadyPreviewForAdmin(photoId: string): Promise<GetReadyPreviewForAdminResult> {
    validatePhotoId(photoId)
    const row = await this.readOne(READY_ADMIN_SQL, photoId)
    if (row === null) return { kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' }
    const projected = projectOwnData(row, STATE_FIELDS)
    if (projected.photo_id !== photoId || projected.photo_status !== 'pending') integrity()
    const current = parseCurrentState(projected, 'pending')
    if (current === null || !isGalleryAdminPreviewReady(current.preview)) integrity()
    return { kind: 'FOUND', revision: current.revision, preview: current.preview }
  }

  async getPendingPhotoProcessingContext(photoId: string): Promise<GetPendingPhotoProcessingContextResult> {
    validatePhotoId(photoId)
    const row = await this.readOne(PENDING_PROCESSING_CONTEXT_SQL, photoId)
    if (row === null) return { kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' }
    const projected = projectOwnData(row, PROCESSING_CONTEXT_FIELDS)
    const parsedPhotoId = requiredString(projected.photo_id)
    const photoSubmissionId = submissionId(projected.photo_submission_id)
    if (parsedPhotoId !== photoId || projected.photo_status !== 'pending'
      || photoSubmissionId !== submissionId(projected.submission_id)) integrity()
    const source = Object.freeze({
      photoId: parsedPhotoId,
      photoStatus: 'pending' as const,
      originalObjectKey: nonEmptyString(projected.original_object_key),
      originalSha256: sha256(projected.original_sha256),
      originalMimeType: originalMimeType(projected.original_mime_type),
    })
    const current = parseCurrentState(projected, 'pending')
    if (current === null || current.revision !== 1 || current.preview.status !== 'PROCESSING'
      || current.preview.version !== 2 || current.preview.claimedSourceSha256 !== source.originalSha256
      || current.history === null || current.history.attemptStatus !== 'PROCESSING'
      || current.history.putOutcome !== 'UNKNOWN') integrity()
    const preview = Object.freeze({ kind: 'FOUND' as const, source, current })
    return Object.freeze({
      kind: 'FOUND' as const,
      photographerName: photographerName(projected.photographer_name),
      preview,
    })
  }

  private async readOne(sql: string, photoId: string): Promise<D1Row | null> {
    try {
      return await this.database.prepare(sql).bind(photoId).first<D1Row>()
    } catch (cause) {
      throw new GalleryAdminPreviewRepositoryError('READ_UNAVAILABLE', cause)
    }
  }
}

const CURRENT_FIELD_NAMES = [
  'current_photo_id', 'current_version', 'current_status', 'current_attempt_id',
  'current_object_key', 'current_source_sha256', 'current_claimed_source_sha256',
  'current_mime_type', 'current_byte_length',
  'current_width', 'current_height', 'current_error_code', 'current_revision',
  'current_created_at', 'current_updated_at', 'current_completed_at',
] as const

const HISTORY_FIELD_NAMES = [
  'history_photo_id', 'history_version', 'history_attempt_id', 'history_exact_object_key',
  'history_attempt_status', 'history_source_sha256', 'history_claimed_source_sha256',
  'history_put_outcome',
  'history_created_at', 'history_updated_at', 'history_completed_at',
] as const

const STATE_FIELDS = ['photo_id', 'photo_status', ...CURRENT_FIELD_NAMES, ...HISTORY_FIELD_NAMES] as const
const PENDING_FIELDS = [
  'photo_id', 'photo_status', 'original_object_key', 'original_sha256', 'original_mime_type',
  ...CURRENT_FIELD_NAMES, ...HISTORY_FIELD_NAMES,
] as const
const PROCESSING_CONTEXT_FIELDS = [
  'photo_id', 'photo_submission_id', 'photo_status', 'photographer_name',
  'original_object_key', 'original_sha256', 'original_mime_type', 'submission_id',
  ...CURRENT_FIELD_NAMES, ...HISTORY_FIELD_NAMES,
] as const

function parseCurrentState(
  row: D1Row,
  photoStatus: string,
  allowNonPendingPhoto = false,
): GalleryAdminPreviewCurrentState | null {
  const currentPresent = row.current_photo_id !== null
  if (!currentPresent) {
    if (CURRENT_FIELD_NAMES.some((field) => row[field] !== null)
      || HISTORY_FIELD_NAMES.some((field) => row[field] !== null)) integrity()
    return null
  }
  const parsedPreview = parsePreviewMetadata({
    photoId: requiredString(row.current_photo_id),
    photoStatus: allowNonPendingPhoto ? 'pending' : photoStatus,
    status: requiredString(row.current_status),
    version: safePositiveInteger(row.current_version),
    attemptId: nullableString(row.current_attempt_id),
    objectKey: nullableString(row.current_object_key),
    mimeType: nullableString(row.current_mime_type),
    byteLength: nullableNumber(row.current_byte_length),
    width: nullableNumber(row.current_width),
    height: nullableNumber(row.current_height),
    sourceSha256: nullableString(row.current_source_sha256),
    claimedSourceSha256: nullableString(row.current_claimed_source_sha256),
    errorCode: nullableString(row.current_error_code),
    createdAt: requiredString(row.current_created_at),
    updatedAt: requiredString(row.current_updated_at),
    completedAt: nullableString(row.current_completed_at),
  })
  const preview = allowNonPendingPhoto && photoStatus !== 'pending'
    ? Object.freeze({ ...parsedPreview, photoStatus })
    : parsedPreview
  if (preview.photoId !== row.photo_id) integrity()
  const revision = safeNonNegativeInteger(row.current_revision)
  const history = parseHistory(row)
  if (preview.attemptId === null) {
    if (history !== null) integrity()
  } else {
    if (history === null
      || history.photoId !== preview.photoId
      || history.version !== preview.version
      || history.attemptId !== preview.attemptId
      || history.exactObjectKey !== preview.objectKey
      || history.attemptStatus !== preview.status
      || history.sourceSha256 !== preview.sourceSha256
      || history.claimedSourceSha256 !== preview.claimedSourceSha256
      || history.updatedAt !== preview.updatedAt
      || history.completedAt !== preview.completedAt) integrity()
  }
  validateReachableState(preview, revision, history)
  return Object.freeze({ revision, preview, history })
}

function validateReachableState(
  preview: GalleryAdminPreviewMetadataRow,
  revision: number,
  history: GalleryAdminPreviewAttemptHistory | null,
): void {
  if (preview.status === 'PENDING') {
    if (preview.version !== 1 || revision !== 0 || history !== null) integrity()
    return
  }
  if (preview.status === 'PROCESSING') {
    if (preview.version !== 2 || revision !== 1 || history === null
      || history.attemptStatus !== 'PROCESSING' || history.putOutcome !== 'UNKNOWN'
      || history.createdAt !== history.updatedAt) integrity()
    return
  }
  if (preview.status === 'READY') {
    if (preview.version !== 2 || revision !== 2 || history === null
      || history.attemptStatus !== 'READY' || history.putOutcome !== 'STORED') integrity()
    return
  }
  if (preview.status === 'FAILED') {
    if (preview.version !== 2 || revision !== 2 || history === null
      || history.attemptStatus !== 'FAILED' || history.putOutcome !== 'UNKNOWN') integrity()
    return
  }
  validateReachableRetiredState(preview, revision, history)
}

function validateReachableRetiredState(
  preview: GalleryAdminPreviewMetadataRow,
  revision: number,
  history: GalleryAdminPreviewAttemptHistory | null,
): void {
  if (preview.attemptId === null) {
    if (preview.version !== 1 || revision !== 1 || history !== null
      || !hasNoOutputMetadata(preview) || preview.errorCode !== null
      || preview.completedAt !== null) integrity()
    return
  }
  if (preview.version !== 2 || history === null || history.attemptStatus !== 'RETIRED') integrity()
  if (revision === 2) {
    if (!hasNoOutputMetadata(preview) || preview.errorCode !== null
      || preview.completedAt !== null || history.putOutcome !== 'UNKNOWN'
      || history.sourceSha256 !== null || history.completedAt !== null) integrity()
    return
  }
  if (revision !== 3) integrity()
  if (isRetiredReadyShape(preview)) {
    if (history.putOutcome !== 'STORED') integrity()
    return
  }
  if (!hasNoOutputMetadata(preview) || preview.errorCode === null
    || preview.completedAt !== null || history.putOutcome !== 'UNKNOWN'
    || history.sourceSha256 !== null || history.completedAt !== null) integrity()
}

function isRetiredReadyShape(preview: GalleryAdminPreviewMetadataRow): boolean {
  return isGalleryAdminPreviewReady({
    ...preview,
    photoStatus: 'pending',
    status: 'READY',
  })
}

function hasNoOutputMetadata(preview: GalleryAdminPreviewMetadataRow): boolean {
  return preview.sourceSha256 === null
    && preview.mimeType === null
    && preview.byteLength === null
    && preview.width === null
    && preview.height === null
}

function parseHistory(row: D1Row): GalleryAdminPreviewAttemptHistory | null {
  const present = row.history_photo_id !== null
  if (!present) {
    if (HISTORY_FIELD_NAMES.some((field) => row[field] !== null)) integrity()
    return null
  }
  const history = {
    photoId: requiredString(row.history_photo_id),
    version: safePositiveInteger(row.history_version),
    attemptId: requiredString(row.history_attempt_id),
    exactObjectKey: requiredString(row.history_exact_object_key),
    attemptStatus: requiredString(row.history_attempt_status),
    sourceSha256: nullableString(row.history_source_sha256),
    claimedSourceSha256: sha256(row.history_claimed_source_sha256),
    putOutcome: requiredString(row.history_put_outcome),
    createdAt: canonicalTimestamp(row.history_created_at),
    updatedAt: canonicalTimestamp(row.history_updated_at),
    completedAt: nullableCanonicalTimestamp(row.history_completed_at),
  }
  if (!['PROCESSING', 'READY', 'FAILED', 'RETIRED'].includes(history.attemptStatus)
    || !['UNKNOWN', 'STORED', 'FAILED', 'AMBIGUOUS'].includes(history.putOutcome)
    || history.version < 2
    || history.updatedAt < history.createdAt
    || (history.completedAt !== null
      && (history.completedAt < history.createdAt || history.completedAt > history.updatedAt))) integrity()
  if (history.attemptStatus === 'PROCESSING'
    && (history.sourceSha256 !== null || history.putOutcome !== 'UNKNOWN' || history.completedAt !== null)) integrity()
  if (history.attemptStatus === 'READY'
    && (history.sourceSha256 !== history.claimedSourceSha256
      || history.putOutcome !== 'STORED' || history.completedAt === null)) integrity()
  if (history.attemptStatus === 'FAILED'
    && (history.sourceSha256 !== null
      || !['UNKNOWN', 'FAILED', 'AMBIGUOUS'].includes(history.putOutcome)
      || history.completedAt !== null)) integrity()
  return Object.freeze(history as GalleryAdminPreviewAttemptHistory)
}

function parsePreviewMetadata(value: unknown): GalleryAdminPreviewMetadataRow {
  try {
    return parseGalleryAdminPreviewMetadataRow(value)
  } catch (cause) {
    throw new GalleryAdminPreviewRepositoryError('DATA_INTEGRITY_FAILURE', cause)
  }
}

function projectOwnData(value: unknown, fields: readonly string[]): D1Row {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) integrity()
  let prototype: object | null
  let keys: (string | symbol)[]
  let descriptors: PropertyDescriptorMap
  try {
    prototype = Object.getPrototypeOf(value)
    keys = Reflect.ownKeys(value)
    descriptors = Object.getOwnPropertyDescriptors(value)
  } catch {
    integrity()
  }
  if ((prototype !== Object.prototype && prototype !== null)
    || keys.length !== fields.length
    || keys.some((key) => typeof key !== 'string')
    || fields.some((field) => !Object.prototype.hasOwnProperty.call(descriptors, field))) integrity()
  const projected: D1Row = Object.create(null) as D1Row
  for (const field of fields) {
    const descriptor = descriptors[field]
    if (!descriptor || descriptor.enumerable !== true
      || !Object.prototype.hasOwnProperty.call(descriptor, 'value')
      || typeof descriptor.get === 'function' || typeof descriptor.set === 'function') integrity()
    projected[field] = descriptor.value
  }
  return projected
}

function validatePhotoId(value: string): void {
  if (!isCanonicalGalleryPhotoId(value)) integrity()
}

function requiredString(value: unknown): string {
  if (typeof value !== 'string') integrity()
  return value
}

function nonEmptyString(value: unknown): string {
  const parsed = requiredString(value)
  if (parsed.trim().length < 1 || /[\u0000-\u001f\u007f]/u.test(parsed)) integrity()
  return parsed
}

function nullableString(value: unknown): string | null {
  return value === null ? null : requiredString(value)
}

function nullableNumber(value: unknown): number | null {
  if (value === null) return null
  if (typeof value !== 'number') integrity()
  return value
}

function safePositiveInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) integrity()
  return value
}

function safeNonNegativeInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) integrity()
  return value
}

function sha256(value: unknown): string {
  const parsed = requiredString(value)
  if (!/^[0-9a-f]{64}$/u.test(parsed)) integrity()
  return parsed
}

function originalMimeType(value: unknown): 'image/jpeg' | 'image/png' | 'image/webp' {
  if (value !== 'image/jpeg' && value !== 'image/png' && value !== 'image/webp') integrity()
  return value
}

function submissionId(value: unknown): string {
  const parsed = requiredString(value)
  if (!/^submission_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(parsed)) {
    integrity()
  }
  return parsed
}

function photographerName(value: unknown): string {
  const parsed = requiredString(value)
  if (!isWellFormedUtf16(parsed) || /\p{Cc}/u.test(parsed) || parsed !== parsed.trim()
    || [...parsed].length < 1 || [...parsed].length > 100) integrity()
  return parsed
}

function isWellFormedUtf16(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) return false
  }
  return true
}

function galleryPhotoStatus(value: unknown): GalleryPhotoStatus {
  if (typeof value !== 'string'
    || ![
      'uploading', 'pending', 'processing', 'approved', 'rejected', 'hidden',
      'processing_failed', 'deleting', 'deleted',
    ].includes(value)) integrity()
  return value as GalleryPhotoStatus
}

function canonicalTimestamp(value: unknown): string {
  const parsed = requiredString(value)
  const milliseconds = Date.parse(parsed)
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(parsed)
    || !Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== parsed) integrity()
  return parsed
}

function nullableCanonicalTimestamp(value: unknown): string | null {
  return value === null ? null : canonicalTimestamp(value)
}

function integrity(): never {
  throw new GalleryAdminPreviewRepositoryError('DATA_INTEGRITY_FAILURE')
}
