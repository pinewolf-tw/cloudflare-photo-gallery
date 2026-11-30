import type {
  ConditionalWriteResult,
  GalleryAtomicMutation,
  GalleryPhotoPatch,
  GalleryRepository,
  GallerySubmissionPatch,
  StoredGalleryPhoto,
  StoredGallerySubmission,
} from '../../src/gallery/serviceTypes.ts'
import { GALLERY_PUBLIC_PHOTO_LIST_MAX_LIMIT } from '../../src/gallery/serviceTypes.ts'
import type { GalleryAuditEvent, GalleryPhotoStatus } from '../../src/gallery/types.ts'

type D1Row = Record<string, unknown>

export class GalleryD1RepositoryError extends Error {
  readonly code: 'CONSTRAINT' | 'DATABASE'
  readonly cause: unknown

  constructor(code: 'CONSTRAINT' | 'DATABASE', message: string, cause: unknown) {
    super(message)
    this.name = 'GalleryD1RepositoryError'
    this.code = code
    this.cause = cause
  }
}

const PHOTO_SELECT = `
  SELECT p.*, s.source
  FROM gallery_photos p
  JOIN gallery_submissions s ON s.id = p.submission_id
`

export class GalleryD1Repository implements GalleryRepository {
  private readonly database: D1Database

  constructor(database: D1Database) {
    this.database = database
  }

  async createSubmission(submission: StoredGallerySubmission, mutation: GalleryAtomicMutation): Promise<void> {
    const statements = [this.database.prepare(`
      INSERT INTO gallery_submissions (
        id, source, status, uploader_nickname, upload_token_hash, upload_token_expires_at,
        upload_token_consumed_at, draft_expires_at, expected_photo_count, uploaded_photo_count,
        uploaded_total_bytes, revision, last_mutation_id, created_at, finalized_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      submission.id, submission.source, submission.status, submission.uploaderNickname,
      submission.uploadTokenHash, submission.uploadTokenExpiresAt, submission.uploadTokenConsumedAt,
      submission.draftExpiresAt, submission.expectedPhotoCount, submission.photoCount,
      submission.totalBytes, submission.revision, mutation.id, submission.createdAt, submission.finalizedAt,
    )]
    statements.push(...this.auditStatements(mutation, 'submission', submission.id))
    await this.runBatch(statements)
  }

  async getSubmission(id: string): Promise<StoredGallerySubmission | null> {
    const row = await this.database.prepare('SELECT * FROM gallery_submissions WHERE id = ?').bind(id).first<D1Row>()
    return row ? mapSubmission(row) : null
  }

  async updateSubmissionIfRevision(
    id: string,
    expectedRevision: number,
    patch: GallerySubmissionPatch,
    mutation: GalleryAtomicMutation,
  ): Promise<ConditionalWriteResult<StoredGallerySubmission>> {
    const update = buildSubmissionUpdate(patch)
    const statements = [this.database.prepare(`
      UPDATE gallery_submissions SET ${update.sql}, revision = revision + 1, last_mutation_id = ?
      WHERE id = ? AND revision = ?
    `).bind(...update.values, mutation.id, id, expectedRevision)]
    statements.push(...this.auditStatements(mutation, 'submission', id))
    statements.push(this.database.prepare('SELECT * FROM gallery_submissions WHERE id = ?').bind(id))
    const results = await this.runBatch(statements)
    return conditionalResult(results[0], results.at(-1), mapSubmission)
  }

  async findUploadedPhoto(submissionId: string, idempotencyKey: string): Promise<StoredGalleryPhoto | null> {
    const row = await this.database.prepare(`${PHOTO_SELECT}
      WHERE p.submission_id = ? AND p.upload_idempotency_key = ?
    `).bind(submissionId, idempotencyKey).first<D1Row>()
    return row ? mapPhoto(row) : null
  }

  async insertPhotoAndIncrement(
    photo: StoredGalleryPhoto,
    expectedSubmissionRevision: number,
    maximumPhotoCount: number | null,
    maximumTotalBytes: number | null,
    mutation: GalleryAtomicMutation,
  ): Promise<ConditionalWriteResult<StoredGallerySubmission>> {
    const statements = [this.database.prepare(`
      UPDATE gallery_submissions
      SET status = 'uploading', uploaded_photo_count = uploaded_photo_count + 1,
          uploaded_total_bytes = uploaded_total_bytes + ?, revision = revision + 1,
          last_mutation_id = ?
      WHERE id = ? AND revision = ? AND status IN ('draft', 'uploading')
        AND (? IS NULL OR uploaded_photo_count + 1 <= ?)
        AND (? IS NULL OR uploaded_total_bytes + ? <= ?)
    `).bind(
      photo.originalBytes, mutation.id, photo.submissionId, expectedSubmissionRevision,
      maximumPhotoCount, maximumPhotoCount,
      maximumTotalBytes, photo.originalBytes, maximumTotalBytes,
    ), this.database.prepare(`
      INSERT INTO gallery_photos (
        id, submission_id, status, sort_order, upload_idempotency_key, upload_request_hash, taken_date,
        photographer_name, pending_photographer_name, stadium, description,
        original_object_key, original_sha256, original_mime_type, original_bytes,
        original_width, original_height, original_orientation,
        active_display_object_key, active_thumbnail_object_key, active_version,
        processing_version, processing_attempt_id, processing_started_at, processing_error_code,
        revision, last_mutation_id, reviewer_id, reviewed_at, published_at, rejected_at,
        purge_after, hidden_at, deleting_at, deleted_at, created_at, updated_at
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM gallery_submissions WHERE id = ? AND last_mutation_id = ?
      )
    `).bind(...photoInsertValues(photo, mutation.id), photo.submissionId, mutation.id)]
    statements.push(...this.auditStatements(mutation, 'photo', photo.id))
    statements.push(this.database.prepare('SELECT * FROM gallery_submissions WHERE id = ?').bind(photo.submissionId))
    const results = await this.runBatch(statements)
    return conditionalResult(results[0], results.at(-1), mapSubmission)
  }

  async finalizeSubmissionIfRevision(
    id: string,
    expectedRevision: number,
    finalizedAt: string,
    mutation: GalleryAtomicMutation,
  ): Promise<ConditionalWriteResult<StoredGallerySubmission>> {
    const statements = [this.database.prepare(`
      UPDATE gallery_submissions
      SET status = 'pending', finalized_at = ?, upload_token_consumed_at = ?,
          revision = revision + 1, last_mutation_id = ?
      WHERE id = ? AND revision = ? AND status IN ('draft', 'uploading')
        AND uploaded_photo_count = expected_photo_count
        AND NOT EXISTS (
          SELECT 1 FROM gallery_photos
          WHERE submission_id = gallery_submissions.id AND status != 'uploading'
        )
    `).bind(finalizedAt, finalizedAt, mutation.id, id, expectedRevision), this.database.prepare(`
      UPDATE gallery_photos
      SET status = 'pending', updated_at = ?, revision = revision + 1, last_mutation_id = ?
      WHERE submission_id = ? AND status = 'uploading'
        AND EXISTS (
          SELECT 1 FROM gallery_submissions
          WHERE id = ? AND last_mutation_id = ?
        )
    `).bind(finalizedAt, mutation.id, id, id, mutation.id)]
    statements.push(...this.auditStatements(mutation, 'submission', id))
    statements.push(this.database.prepare('SELECT * FROM gallery_submissions WHERE id = ?').bind(id))
    const results = await this.runBatch(statements)
    return conditionalResult(results[0], results.at(-1), mapSubmission)
  }

  async getPhoto(id: string): Promise<StoredGalleryPhoto | null> {
    const row = await this.database.prepare(`${PHOTO_SELECT} WHERE p.id = ?`).bind(id).first<D1Row>()
    return row ? mapPhoto(row) : null
  }

  async listPhotosBySubmission(submissionId: string): Promise<StoredGalleryPhoto[]> {
    const result = await this.database.prepare(`${PHOTO_SELECT}
      WHERE p.submission_id = ? ORDER BY p.sort_order, p.id
    `).bind(submissionId).all<D1Row>()
    return result.results.map(mapPhoto)
  }

  async listApprovedPublicPhotos(limit: number): Promise<StoredGalleryPhoto[]> {
    assertPublicPhotoListLimit(limit)
    const result = await this.database.prepare(`${PHOTO_SELECT}
      WHERE p.status = 'approved'
      ORDER BY p.published_at DESC, p.id DESC
      LIMIT ?
    `).bind(limit).all<D1Row>()
    return result.results.map(mapPhoto)
  }

  async updatePhotoIfRevision(
    id: string,
    expectedRevision: number,
    allowedStatuses: readonly GalleryPhotoStatus[],
    patch: GalleryPhotoPatch,
    mutation: GalleryAtomicMutation,
  ): Promise<ConditionalWriteResult<StoredGalleryPhoto>> {
    if (allowedStatuses.length === 0) throw new Error('At least one allowed status is required.')
    const update = buildPhotoUpdate(patch)
    const statusPlaceholders = allowedStatuses.map(() => '?').join(', ')
    const statements = [this.database.prepare(`
      UPDATE gallery_photos SET ${update.sql}, revision = revision + 1, last_mutation_id = ?
      WHERE id = ? AND revision = ? AND status IN (${statusPlaceholders})
    `).bind(...update.values, mutation.id, id, expectedRevision, ...allowedStatuses)]
    statements.push(...this.auditStatements(mutation, 'photo', id))
    statements.push(this.database.prepare(`${PHOTO_SELECT} WHERE p.id = ?`).bind(id))
    const results = await this.runBatch(statements)
    return conditionalResult(results[0], results.at(-1), mapPhoto)
  }

  async listRejectedDue(now: string): Promise<StoredGalleryPhoto[]> {
    const result = await this.database.prepare(`${PHOTO_SELECT}
      WHERE p.status = 'rejected' AND p.purge_after IS NOT NULL AND p.purge_after <= ?
      ORDER BY p.purge_after, p.id
    `).bind(now).all<D1Row>()
    return result.results.map(mapPhoto)
  }

  async listExpiredDrafts(now: string): Promise<StoredGallerySubmission[]> {
    const result = await this.database.prepare(`
      SELECT * FROM gallery_submissions
      WHERE status IN ('draft', 'uploading') AND draft_expires_at <= ?
      ORDER BY draft_expires_at, id
    `).bind(now).all<D1Row>()
    return result.results.map(mapSubmission)
  }

  async findAuditByIdempotency(
    action: GalleryAuditEvent['action'],
    idempotencyKey: string,
    actorId: string,
  ): Promise<GalleryAuditEvent | null> {
    const row = await this.database.prepare(`
      SELECT * FROM gallery_audit_log
      WHERE actor_type = 'admin' AND actor_id = ? AND action = ? AND idempotency_key = ?
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).bind(actorId, action, idempotencyKey).first<D1Row>()
    return row ? mapAudit(row) : null
  }

  async listAudit(): Promise<GalleryAuditEvent[]> {
    const result = await this.database.prepare(`
      SELECT * FROM gallery_audit_log ORDER BY created_at, id
    `).all<D1Row>()
    return result.results.map(mapAudit)
  }

  private auditStatements(
    mutation: GalleryAtomicMutation,
    guardKind: 'submission' | 'photo',
    guardId: string,
  ): D1PreparedStatement[] {
    const guardTable = guardKind === 'submission' ? 'gallery_submissions' : 'gallery_photos'
    return mutation.auditEvents.map((event) => this.database.prepare(`
      INSERT INTO gallery_audit_log (
        id, actor_type, actor_id, action, submission_id, photo_id, request_id,
        idempotency_key, details_json, created_at
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM ${guardTable} WHERE id = ? AND last_mutation_id = ?)
    `).bind(
      event.id, event.actorType, event.actorId, event.action, event.submissionId, event.photoId,
      event.requestId, event.idempotencyKey, JSON.stringify(event.details), event.createdAt,
      guardId, mutation.id,
    ))
  }

  private async runBatch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    try {
      return await this.database.batch(statements)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      const constraint = /constraint|unique|foreign key/i.test(message)
      throw new GalleryD1RepositoryError(
        constraint ? 'CONSTRAINT' : 'DATABASE',
        constraint ? 'Gallery database constraint rejected the mutation.' : 'Gallery database operation failed.',
        cause,
      )
    }
  }
}

function conditionalResult<T>(
  updateResult: D1Result,
  selectResult: D1Result | undefined,
  mapper: (row: D1Row) => T,
): ConditionalWriteResult<T> {
  const row = selectResult?.results?.[0] as D1Row | undefined
  if (!row) throw new GalleryD1RepositoryError('DATABASE', 'Gallery row disappeared during mutation.', null)
  const value = mapper(row)
  const changes = updateResult.meta?.changes
  if (changes === 1) return { applied: true, value }
  if (changes === 0) return { applied: false, current: value }
  throw new GalleryD1RepositoryError(
    'DATABASE',
    'Gallery mutation outcome is ambiguous because D1 returned invalid affected-row metadata.',
    null,
  )
}

function buildSubmissionUpdate(patch: GallerySubmissionPatch): { sql: string; values: unknown[] } {
  const fields: string[] = []
  const values: unknown[] = []
  add(fields, values, 'status', patch.status)
  add(fields, values, 'uploaded_photo_count', patch.photoCount)
  add(fields, values, 'uploaded_total_bytes', patch.totalBytes)
  add(fields, values, 'finalized_at', patch.finalizedAt)
  add(fields, values, 'upload_token_consumed_at', patch.uploadTokenConsumedAt)
  if (fields.length === 0) throw new Error('Empty submission patch is not allowed.')
  return { sql: fields.join(', '), values }
}

function buildPhotoUpdate(patch: GalleryPhotoPatch): { sql: string; values: unknown[] } {
  const fields: string[] = []
  const values: unknown[] = []
  add(fields, values, 'status', patch.status)
  if (patch.metadata !== undefined) {
    add(fields, values, 'taken_date', patch.metadata.takenDate)
    add(fields, values, 'photographer_name', patch.metadata.photographerName)
    add(fields, values, 'stadium', patch.metadata.stadium)
    add(fields, values, 'description', patch.metadata.description)
  }
  const mapping: ReadonlyArray<[string, unknown]> = [
    ['pending_photographer_name', patch.pendingPhotographerName],
    ['active_display_object_key', patch.activeDisplayObjectKey],
    ['active_thumbnail_object_key', patch.activeThumbnailObjectKey],
    ['active_version', patch.activeVersion],
    ['processing_version', patch.processingVersion],
    ['processing_attempt_id', patch.processingAttemptId],
    ['processing_started_at', patch.processingStartedAt],
    ['processing_error_code', patch.processingErrorCode],
    ['reviewer_id', patch.reviewerId], ['reviewed_at', patch.reviewedAt],
    ['published_at', patch.publishedAt], ['rejected_at', patch.rejectedAt],
    ['purge_after', patch.purgeAfter], ['hidden_at', patch.hiddenAt],
    ['deleting_at', patch.deletingAt], ['deleted_at', patch.deletedAt],
    ['updated_at', patch.updatedAt],
  ]
  for (const [column, value] of mapping) add(fields, values, column, value)
  return { sql: fields.join(', '), values }
}

function add(fields: string[], values: unknown[], column: string, value: unknown): void {
  if (value === undefined) return
  fields.push(`${column} = ?`)
  values.push(value)
}

function photoInsertValues(photo: StoredGalleryPhoto, mutationId: string): unknown[] {
  return [
    photo.id, photo.submissionId, photo.status, photo.sortOrder, photo.uploadIdempotencyKey,
    photo.uploadRequestHash ?? null,
    photo.metadata.takenDate, photo.metadata.photographerName, photo.pendingPhotographerName,
    photo.metadata.stadium, photo.metadata.description, photo.originalObjectKey, photo.originalSha256,
    photo.originalMimeType, photo.originalBytes, photo.width, photo.height, photo.originalOrientation,
    photo.activeDisplayObjectKey, photo.activeThumbnailObjectKey, photo.activeVersion,
    photo.processingVersion, photo.processingAttemptId, photo.processingStartedAt, photo.processingErrorCode,
    photo.revision, mutationId, photo.reviewerId, photo.reviewedAt, photo.publishedAt, photo.rejectedAt,
    photo.purgeAfter, photo.hiddenAt, photo.deletingAt, photo.deletedAt, photo.createdAt, photo.updatedAt,
  ]
}

function mapSubmission(row: D1Row): StoredGallerySubmission {
  return {
    id: text(row.id), source: row.source as StoredGallerySubmission['source'],
    status: row.status as StoredGallerySubmission['status'], uploaderNickname: nullableText(row.uploader_nickname),
    uploadTokenExpiresAt: nullableText(row.upload_token_expires_at), draftExpiresAt: text(row.draft_expires_at),
    photoCount: integer(row.uploaded_photo_count), totalBytes: integer(row.uploaded_total_bytes),
    createdAt: text(row.created_at), finalizedAt: nullableText(row.finalized_at),
    expectedPhotoCount: integer(row.expected_photo_count), uploadTokenHash: nullableText(row.upload_token_hash),
    uploadTokenConsumedAt: nullableText(row.upload_token_consumed_at), revision: integer(row.revision),
    lastMutationId: nullableText(row.last_mutation_id),
  }
}

function mapPhoto(row: D1Row): StoredGalleryPhoto {
  return {
    id: text(row.id), submissionId: text(row.submission_id), source: row.source as StoredGalleryPhoto['source'],
    sortOrder: integer(row.sort_order), status: row.status as StoredGalleryPhoto['status'],
    metadata: { takenDate: text(row.taken_date), photographerName: text(row.photographer_name),
      stadium: nullableText(row.stadium), description: nullableText(row.description) },
    pendingPhotographerName: nullableText(row.pending_photographer_name),
    originalObjectKey: text(row.original_object_key), originalSha256: text(row.original_sha256),
    originalMimeType: row.original_mime_type as StoredGalleryPhoto['originalMimeType'],
    originalBytes: integer(row.original_bytes), originalOrientation: integer(row.original_orientation),
    activeDisplayObjectKey: nullableText(row.active_display_object_key),
    activeThumbnailObjectKey: nullableText(row.active_thumbnail_object_key), activeVersion: integer(row.active_version),
    processingVersion: nullableInteger(row.processing_version), processingAttemptId: nullableText(row.processing_attempt_id),
    processingStartedAt: nullableText(row.processing_started_at), reviewerId: nullableText(row.reviewer_id),
    reviewedAt: nullableText(row.reviewed_at), publishedAt: nullableText(row.published_at),
    rejectedAt: nullableText(row.rejected_at), purgeAfter: nullableText(row.purge_after),
    hiddenAt: nullableText(row.hidden_at), deletingAt: nullableText(row.deleting_at), deletedAt: nullableText(row.deleted_at),
    createdAt: text(row.created_at), updatedAt: text(row.updated_at), width: integer(row.original_width),
    height: integer(row.original_height), revision: integer(row.revision),
    uploadIdempotencyKey: text(row.upload_idempotency_key),
    uploadRequestHash: row.upload_request_hash === undefined ? null : nullableText(row.upload_request_hash),
    processingErrorCode: nullableText(row.processing_error_code),
    lastMutationId: nullableText(row.last_mutation_id),
  }
}

function mapAudit(row: D1Row): GalleryAuditEvent {
  return {
    id: text(row.id), action: row.action as GalleryAuditEvent['action'],
    actorType: row.actor_type as GalleryAuditEvent['actorType'], actorId: nullableText(row.actor_id),
    submissionId: nullableText(row.submission_id), photoId: nullableText(row.photo_id),
    requestId: nullableText(row.request_id), idempotencyKey: nullableText(row.idempotency_key),
    details: JSON.parse(text(row.details_json)) as Record<string, unknown>, createdAt: text(row.created_at),
  }
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new GalleryD1RepositoryError('DATABASE', 'Unexpected text column.', null)
  return value
}
function nullableText(value: unknown): string | null { return value === null ? null : text(value) }
function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new GalleryD1RepositoryError('DATABASE', 'Unexpected integer column.', null)
  return value
}
function nullableInteger(value: unknown): number | null { return value === null ? null : integer(value) }

function assertPublicPhotoListLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > GALLERY_PUBLIC_PHOTO_LIST_MAX_LIMIT) {
    throw new RangeError(`Public photo list limit must be between 1 and ${GALLERY_PUBLIC_PHOTO_LIST_MAX_LIMIT}.`)
  }
}
