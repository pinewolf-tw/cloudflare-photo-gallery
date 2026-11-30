import type {
  GalleryAuditEvent,
  GalleryPhoto,
  GalleryPhotoStatus,
  GallerySubmission,
  GallerySubmissionStatus,
} from './types.ts'

export interface StoredGallerySubmission extends GallerySubmission {
  expectedPhotoCount: number
  uploadTokenHash: string | null
  uploadTokenConsumedAt: string | null
  revision: number
  lastMutationId: string | null
}

export interface StoredGalleryPhoto extends GalleryPhoto {
  width: number
  height: number
  revision: number
  uploadIdempotencyKey: string
  uploadRequestHash?: string | null
  processingErrorCode: string | null
  lastMutationId: string | null
}

export const GALLERY_PUBLIC_PHOTO_LIST_MAX_LIMIT = 50

export interface GalleryAtomicMutation {
  id: string
  auditEvents: readonly GalleryAuditEvent[]
}

export interface GalleryPhotoPatch {
  status?: GalleryPhotoStatus
  metadata?: GalleryPhoto['metadata']
  pendingPhotographerName?: string | null
  activeDisplayObjectKey?: string | null
  activeThumbnailObjectKey?: string | null
  activeVersion?: number
  processingVersion?: number | null
  processingAttemptId?: string | null
  processingStartedAt?: string | null
  processingErrorCode?: string | null
  reviewerId?: string | null
  reviewedAt?: string | null
  publishedAt?: string | null
  rejectedAt?: string | null
  purgeAfter?: string | null
  hiddenAt?: string | null
  deletingAt?: string | null
  deletedAt?: string | null
  updatedAt: string
}

export interface GallerySubmissionPatch {
  status?: GallerySubmissionStatus
  photoCount?: number
  totalBytes?: number
  finalizedAt?: string | null
  uploadTokenConsumedAt?: string | null
}

export type ConditionalWriteResult<T> =
  | { applied: true; value: T }
  | { applied: false; current: T }

export interface GalleryRepository {
  createSubmission(submission: StoredGallerySubmission, mutation: GalleryAtomicMutation): Promise<void>
  getSubmission(id: string): Promise<StoredGallerySubmission | null>
  updateSubmissionIfRevision(
    id: string,
    expectedRevision: number,
    patch: GallerySubmissionPatch,
    mutation: GalleryAtomicMutation,
  ): Promise<ConditionalWriteResult<StoredGallerySubmission>>
  findUploadedPhoto(submissionId: string, idempotencyKey: string): Promise<StoredGalleryPhoto | null>
  insertPhotoAndIncrement(
    photo: StoredGalleryPhoto,
    expectedSubmissionRevision: number,
    maximumPhotoCount: number | null,
    maximumTotalBytes: number | null,
    mutation: GalleryAtomicMutation,
  ): Promise<ConditionalWriteResult<StoredGallerySubmission>>
  finalizeSubmissionIfRevision(
    id: string,
    expectedRevision: number,
    finalizedAt: string,
    mutation: GalleryAtomicMutation,
  ): Promise<ConditionalWriteResult<StoredGallerySubmission>>
  getPhoto(id: string): Promise<StoredGalleryPhoto | null>
  listPhotosBySubmission(submissionId: string): Promise<StoredGalleryPhoto[]>
  listApprovedPublicPhotos(limit: number): Promise<StoredGalleryPhoto[]>
  updatePhotoIfRevision(
    id: string,
    expectedRevision: number,
    allowedStatuses: readonly GalleryPhotoStatus[],
    patch: GalleryPhotoPatch,
    mutation: GalleryAtomicMutation,
  ): Promise<ConditionalWriteResult<StoredGalleryPhoto>>
  listRejectedDue(now: string): Promise<StoredGalleryPhoto[]>
  listExpiredDrafts(now: string): Promise<StoredGallerySubmission[]>
  findAuditByIdempotency(
    action: GalleryAuditEvent['action'],
    idempotencyKey: string,
    actorId: string,
  ): Promise<GalleryAuditEvent | null>
  listAudit(): Promise<GalleryAuditEvent[]>
}

export interface GalleryObjectStorage {
  put(key: string, bytes: ArrayBuffer, metadata?: Readonly<Record<string, string>>): Promise<void>
  get(key: string): Promise<ArrayBuffer | null>
  delete(key: string): Promise<void>
  has(key: string): Promise<boolean>
}

export interface GalleryServiceClock {
  now(): Date
}

export interface GalleryServiceIds {
  next(prefix: 'submission' | 'photo' | 'audit' | 'attempt' | 'object' | 'mutation'): string
}

export interface GalleryTokenProvider {
  create(): string
  hash(token: string): Promise<string>
}

export interface GalleryServiceErrorOptions {
  retryable?: boolean
  cause?: unknown
}

export class GalleryServiceError extends Error {
  readonly code: string
  readonly retryable: boolean

  constructor(code: string, message: string, options: GalleryServiceErrorOptions = {}) {
    super(message, { cause: options.cause })
    this.name = 'GalleryServiceError'
    this.code = code
    this.retryable = options.retryable ?? false
  }
}
