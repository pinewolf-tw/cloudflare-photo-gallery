import { galleryConfig } from './config.ts'
import type {
  GalleryAllowedMimeType,
  GalleryPhoto,
  GalleryPhotoMetadata,
  GalleryPublicPhoto,
  GalleryUploadPolicy,
  GalleryUploadSource,
  GalleryWatermarkConfig,
} from './types.ts'

export const MEBIBYTE = 1024 * 1024
export const GALLERY_MAX_FILE_BYTES = galleryConfig.maxFileMiB * MEBIBYTE
export const GALLERY_FAN_MAX_PHOTOS = galleryConfig.maxPhotos
export const GALLERY_FAN_MAX_SUBMISSION_BYTES = galleryConfig.maxSubmissionMiB * MEBIBYTE
export const GALLERY_PUBLIC_ACTIVE_STATUSES = ['approved', 'processing', 'processing_failed'] as const

export const DEFAULT_GALLERY_UPLOAD_POLICY: GalleryUploadPolicy = {
  maxFileBytes: GALLERY_MAX_FILE_BYTES,
  fanMaxPhotosPerSubmission: GALLERY_FAN_MAX_PHOTOS,
  fanMaxSubmissionBytes: GALLERY_FAN_MAX_SUBMISSION_BYTES,
  allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
  allowAnimatedWebP: false,
  rejectedRetentionDays: galleryConfig.rejectedRetentionDays,
  uploadTokenTtlSeconds: 15 * 60,
  draftTtlSeconds: 24 * 60 * 60,
  uploadTransport: 'one-photo-per-request',
}

export const DEFAULT_GALLERY_WATERMARK_CONFIG: GalleryWatermarkConfig = {
  domainText: galleryConfig.watermarkText,
  opacity: 0.72,
  position: 'bottom-right',
  marginRatio: 0.025,
  baseFontSizeRatio: 0.025,
  minimumFontPixels: 14,
  maximumWidthRatio: 0.88,
  shadow: {
    enabled: true,
    color: 'rgba(0, 0, 0, 0.7)',
    blurRatio: 0.005,
  },
}

export interface GalleryFileCandidate {
  size: number
  mimeType: string
  isAnimated?: boolean
}

export interface GalleryValidationIssue {
  code: string
  message: string
  index?: number
}

export interface GalleryValidationResult {
  valid: boolean
  issues: GalleryValidationIssue[]
}

export function validateGalleryFile(
  file: GalleryFileCandidate,
  policy: GalleryUploadPolicy = DEFAULT_GALLERY_UPLOAD_POLICY,
): GalleryValidationResult {
  const issues: GalleryValidationIssue[] = []
  if (!Number.isSafeInteger(file.size) || file.size <= 0) {
    issues.push({ code: 'INVALID_FILE_SIZE', message: 'File size must be a positive integer.' })
  } else if (file.size > policy.maxFileBytes) {
    issues.push({ code: 'FILE_TOO_LARGE', message: `A photo cannot exceed ${policy.maxFileBytes} bytes.` })
  }

  if (!policy.allowedMimeTypes.includes(file.mimeType as GalleryAllowedMimeType)) {
    issues.push({ code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Only JPEG, PNG, and WebP are allowed.' })
  }
  if (file.mimeType === 'image/webp' && file.isAnimated !== false) {
    issues.push({ code: 'ANIMATED_WEBP_NOT_ALLOWED', message: 'WebP must be verified as static.' })
  }
  return { valid: issues.length === 0, issues }
}

export function validateGalleryUploadBatch(
  source: GalleryUploadSource,
  files: readonly GalleryFileCandidate[],
  policy: GalleryUploadPolicy = DEFAULT_GALLERY_UPLOAD_POLICY,
): GalleryValidationResult {
  const issues: GalleryValidationIssue[] = []
  if (files.length === 0) {
    issues.push({ code: 'EMPTY_SUBMISSION', message: 'At least one photo is required.' })
  }
  if (source === 'fan' && files.length > policy.fanMaxPhotosPerSubmission) {
    issues.push({ code: 'TOO_MANY_PHOTOS', message: `Fan submissions allow at most ${policy.fanMaxPhotosPerSubmission} photos.` })
  }
  if (source === 'fan' && files.reduce((total, file) => total + file.size, 0) > policy.fanMaxSubmissionBytes) {
    issues.push({ code: 'SUBMISSION_TOO_LARGE', message: `Fan submission bytes cannot exceed ${policy.fanMaxSubmissionBytes}.` })
  }
  files.forEach((file, index) => {
    for (const issue of validateGalleryFile(file, policy).issues) issues.push({ ...issue, index })
  })
  return { valid: issues.length === 0, issues }
}

export function isGalleryUploadTokenExpired(expiresAt: string, now = new Date()): boolean {
  const expiresAtMs = Date.parse(expiresAt)
  return !Number.isFinite(expiresAtMs) || expiresAtMs <= now.getTime()
}

export function calculateRejectedPurgeAt(rejectedAt: string, retentionDays = DEFAULT_GALLERY_UPLOAD_POLICY.rejectedRetentionDays): string {
  const rejectedAtMs = Date.parse(rejectedAt)
  if (!Number.isFinite(rejectedAtMs) || !Number.isInteger(retentionDays) || retentionDays < 1) {
    throw new TypeError('A valid rejection time and positive retention period are required.')
  }
  return new Date(rejectedAtMs + retentionDays * 24 * 60 * 60 * 1000).toISOString()
}

export function canExceedFanPhotoLimit(source: GalleryUploadSource): boolean {
  return source === 'admin'
}

export function canDirectPublish(source: GalleryUploadSource): boolean {
  return source === 'admin'
}

export function formatGalleryWatermark(
  photographerName: string,
  config: GalleryWatermarkConfig = DEFAULT_GALLERY_WATERMARK_CONFIG,
): string {
  return `© ${photographerName.trim()} | ${config.domainText.trim()}`
}

export function requiresReprocessingForMetadataChange(
  current: GalleryPhotoMetadata,
  next: GalleryPhotoMetadata,
): boolean {
  return current.photographerName.trim() !== next.photographerName.trim()
}

export function isValidGalleryTakenDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

export function toPublicGalleryPhoto(
  photo: GalleryPhoto,
  dimensions: { width: number; height: number },
  resolvePublicUrl: (objectKey: string) => string,
): GalleryPublicPhoto | null {
  if (!isGalleryPhotoPublic(photo) || !photo.publishedAt) return null
  return {
    id: photo.id,
    takenDate: photo.metadata.takenDate,
    photographerName: photo.metadata.photographerName,
    stadium: photo.metadata.stadium,
    description: photo.metadata.description,
    displayUrl: resolvePublicUrl(photo.activeDisplayObjectKey as string),
    thumbnailUrl: resolvePublicUrl(photo.activeThumbnailObjectKey as string),
    width: dimensions.width,
    height: dimensions.height,
    version: photo.activeVersion,
    publishedAt: photo.publishedAt,
  }
}

export function isGalleryPhotoPublic(photo: GalleryPhoto): boolean {
  return (GALLERY_PUBLIC_ACTIVE_STATUSES as readonly string[]).includes(photo.status)
    && photo.activeVersion > 0
    && photo.activeDisplayObjectKey !== null
    && photo.activeThumbnailObjectKey !== null
    && photo.publishedAt !== null
}
