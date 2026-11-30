import type {
  GalleryAuditEvent,
  GalleryPhotoMetadata,
  GalleryPhotoStatus,
  GalleryPublicPhoto,
  GalleryReport,
  GallerySubmissionStatus,
  GalleryUploadSource,
} from './types.ts'

export interface GalleryApiError {
  error: { code: string; message: string; field?: string }
}

export interface InitializeGallerySubmissionRequest {
  source: 'fan'
  photoCount: number
  batchDefaults?: Partial<GalleryPhotoMetadata>
  uploaderNickname?: string
  turnstileToken: string
}

export interface InitializeGallerySubmissionResponse {
  submissionId: string
  uploadToken: string
  uploadTokenExpiresAt: string
  draftExpiresAt: string
  uploadMode: 'one-photo-per-request'
  maxFileBytes: number
}

export interface UploadGalleryPhotoRequest {
  submissionId: string
  uploadToken: string
  idempotencyKey: string
  metadata: GalleryPhotoMetadata
  file: Blob
}

export interface UploadGalleryPhotoResponse {
  photoId: string
  status: 'uploading'
  receivedBytes: number
}

export interface FinalizeGallerySubmissionRequest {
  submissionId: string
  uploadToken: string
  photoIds: string[]
}

export interface FinalizeGallerySubmissionResponse {
  submissionId: string
  status: GallerySubmissionStatus
  acceptedPhotoIds: string[]
}

export interface ListPublicGalleryRequest {
  cursor?: string
  limit?: number
  takenDate?: string
}

export interface GalleryDateGroup {
  takenDate: string
  photos: GalleryPublicPhoto[]
}

export interface ListPublicGalleryResponse {
  groups: GalleryDateGroup[]
  nextCursor: string | null
}

export interface GetPublicGalleryPhotoResponse {
  photo: GalleryPublicPhoto
}

export interface CreateGalleryReportRequest {
  photoId: string
  reason: string
  details?: string
  reporterContact?: string
  turnstileToken: string
}

export interface CreateGalleryReportResponse {
  reportId: string
  status: GalleryReport['status']
}

export interface ListAdminGalleryPhotosRequest {
  status?: GalleryPhotoStatus
  cursor?: string
  limit?: number
}

export interface AdminGalleryPhotoSummary {
  id: string
  submissionId: string
  source: GalleryUploadSource
  status: GalleryPhotoStatus
  metadata: GalleryPhotoMetadata
  privatePreviewToken: string
  createdAt: string
}

export interface ListAdminGalleryPhotosResponse {
  photos: AdminGalleryPhotoSummary[]
  nextCursor: string | null
}

export interface ReviewGalleryPhotoRequest {
  decision: 'approve' | 'reject'
  reason?: string
  idempotencyKey: string
}

export interface UpdateGalleryPhotoMetadataRequest {
  metadata: GalleryPhotoMetadata
  idempotencyKey: string
}

export interface AdminGalleryPhotoMutationResponse {
  photoId: string
  status: GalleryPhotoStatus
  processingAttemptId: string | null
  activeVersion: number
}

export interface InitializeAdminGalleryUploadRequest {
  photoCount: number
  batchDefaults?: Partial<GalleryPhotoMetadata>
}

export interface InitializeAdminGalleryUploadResponse {
  submissionId: string
  source: 'admin'
  uploadMode: 'one-photo-per-request'
  maxFileBytes: number
}

export interface AdminUploadGalleryPhotoRequest {
  submissionId: string
  idempotencyKey: string
  metadata: GalleryPhotoMetadata
  file: Blob
}

export interface DirectPublishGallerySubmissionRequest {
  submissionId: string
  photoIds: string[]
  idempotencyKey: string
}

export interface DirectPublishGallerySubmissionResponse {
  submissionId: string
  acceptedPhotoIds: string[]
  processingPhotoIds: string[]
}

export interface AdminGalleryPhotoActionRequest {
  action: 'hide' | 'delete' | 'reprocess'
  reason?: string
  idempotencyKey: string
}

export interface ListGalleryAuditLogRequest {
  cursor?: string
  limit?: number
  photoId?: string
  submissionId?: string
}

export interface ListGalleryAuditLogResponse {
  events: GalleryAuditEvent[]
  nextCursor: string | null
}
