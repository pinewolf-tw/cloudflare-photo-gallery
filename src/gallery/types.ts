export type GalleryUploadSource = 'fan' | 'admin'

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

export type GallerySubmissionStatus =
  | 'draft'
  | 'uploading'
  | 'pending'
  | 'partially_reviewed'
  | 'completed'
  | 'expired'
  | 'deleting'
  | 'deleted'

export interface GalleryPhotoMetadata {
  takenDate: string
  photographerName: string
  stadium: string | null
  description: string | null
}

export interface GallerySubmission {
  id: string
  source: GalleryUploadSource
  status: GallerySubmissionStatus
  uploaderNickname: string | null
  uploadTokenExpiresAt: string | null
  draftExpiresAt: string
  photoCount: number
  totalBytes: number
  createdAt: string
  finalizedAt: string | null
}

export interface GalleryPhoto {
  id: string
  submissionId: string
  source: GalleryUploadSource
  sortOrder: number
  status: GalleryPhotoStatus
  metadata: GalleryPhotoMetadata
  pendingPhotographerName: string | null
  originalObjectKey: string
  originalSha256: string
  originalMimeType: GalleryAllowedMimeType
  originalBytes: number
  originalOrientation: number
  activeDisplayObjectKey: string | null
  activeThumbnailObjectKey: string | null
  activeVersion: number
  processingVersion: number | null
  processingAttemptId: string | null
  processingStartedAt: string | null
  reviewerId: string | null
  reviewedAt: string | null
  publishedAt: string | null
  rejectedAt: string | null
  purgeAfter: string | null
  hiddenAt: string | null
  deletingAt: string | null
  deletedAt: string | null
  createdAt: string
  updatedAt: string
}

export type GalleryAuditAction =
  | 'submission.created'
  | 'submission.finalized'
  | 'photo.uploaded'
  | 'photo.approved'
  | 'photo.rejected'
  | 'photo.metadata_updated'
  | 'photo.processing_started'
  | 'photo.processing_succeeded'
  | 'photo.processing_failed'
  | 'photo.hidden'
  | 'photo.delete_requested'
  | 'photo.deleted'
  | 'photo.processing_retried'

export interface GalleryAuditEvent {
  id: string
  action: GalleryAuditAction
  actorType: 'fan' | 'admin' | 'system'
  actorId: string | null
  submissionId: string | null
  photoId: string | null
  requestId: string | null
  idempotencyKey: string | null
  details: Readonly<Record<string, unknown>>
  createdAt: string
}

export type GalleryReportStatus = 'pending' | 'resolved' | 'dismissed'

export interface GalleryReport {
  id: string
  photoId: string
  reason: string
  details: string | null
  reporterContact: string | null
  status: GalleryReportStatus
  createdAt: string
  resolvedAt: string | null
  resolvedBy: string | null
}

export type GalleryAllowedMimeType = 'image/jpeg' | 'image/png' | 'image/webp'

export interface GalleryUploadPolicy {
  maxFileBytes: number
  fanMaxPhotosPerSubmission: number
  fanMaxSubmissionBytes: number
  allowedMimeTypes: readonly GalleryAllowedMimeType[]
  allowAnimatedWebP: false
  rejectedRetentionDays: number
  uploadTokenTtlSeconds: number
  draftTtlSeconds: number
  uploadTransport: 'one-photo-per-request'
}

export interface GalleryWatermarkConfig {
  domainText: string
  opacity: number
  position: 'bottom-right'
  marginRatio: number
  baseFontSizeRatio: number
  minimumFontPixels: number
  maximumWidthRatio: number
  shadow: {
    enabled: boolean
    color: string
    blurRatio: number
  }
}

export interface GalleryDerivativeSpec {
  format: 'image/webp'
  maxLongestEdge: number
  stripMetadata: true
}

export interface GalleryPublicPhoto {
  id: string
  takenDate: string
  photographerName: string
  stadium: string | null
  description: string | null
  displayUrl: string
  thumbnailUrl: string
  width: number
  height: number
  version: number
  publishedAt: string
}
