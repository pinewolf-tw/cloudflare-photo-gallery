import type { GalleryPhoto, GalleryPhotoMetadata, GalleryPhotoStatus } from './types.ts'
import { requiresReprocessingForMetadataChange } from './policy.ts'

const PHOTO_TRANSITIONS: Readonly<Record<GalleryPhotoStatus, readonly GalleryPhotoStatus[]>> = {
  uploading: ['pending', 'processing', 'deleting'],
  pending: ['processing', 'rejected', 'deleting'],
  processing: ['approved', 'processing_failed', 'deleting'],
  approved: ['processing', 'hidden', 'deleting'],
  rejected: ['processing', 'deleting'],
  hidden: ['processing', 'deleting'],
  processing_failed: ['processing', 'rejected', 'hidden', 'deleting'],
  deleting: ['deleted'],
  deleted: [],
}

export function canTransitionGalleryPhoto(
  from: GalleryPhotoStatus,
  to: GalleryPhotoStatus,
): boolean {
  return PHOTO_TRANSITIONS[from].includes(to)
}

export function assertGalleryPhotoTransition(
  from: GalleryPhotoStatus,
  to: GalleryPhotoStatus,
): void {
  if (!canTransitionGalleryPhoto(from, to)) {
    throw new Error(`Illegal gallery photo transition: ${from} -> ${to}`)
  }
}

export interface GalleryMetadataUpdatePlan {
  requiresReprocessing: boolean
  nextStatus: GalleryPhotoStatus
  stagedPhotographerName: string | null
}

export function planGalleryMetadataUpdate(
  photo: Pick<GalleryPhoto, 'status' | 'activeVersion' | 'metadata'>,
  nextMetadata: GalleryPhotoMetadata,
): GalleryMetadataUpdatePlan {
  const watermarkChanged = requiresReprocessingForMetadataChange(photo.metadata, nextMetadata)
  const hasPublishedVersion = photo.activeVersion > 0
  if (watermarkChanged && hasPublishedVersion) {
    return {
      requiresReprocessing: true,
      nextStatus: 'processing',
      stagedPhotographerName: nextMetadata.photographerName.trim(),
    }
  }
  return {
    requiresReprocessing: false,
    nextStatus: photo.status,
    stagedPhotographerName: null,
  }
}

export function processingAttemptIsCurrent(
  currentAttemptId: string | null,
  completedAttemptId: string,
): boolean {
  return currentAttemptId !== null && currentAttemptId === completedAttemptId
}
