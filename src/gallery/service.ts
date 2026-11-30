import type {
  GalleryImageDerivativeProcessor,
  GalleryImageInput,
  GalleryImageValidator,
  GalleryValidatedImage,
} from './imageProcessor.ts'
import {
  DEFAULT_GALLERY_UPLOAD_POLICY,
  calculateRejectedPurgeAt,
  isGalleryUploadTokenExpired,
  isValidGalleryTakenDate,
  toPublicGalleryPhoto,
  validateGalleryFile,
} from './policy.ts'
import type {
  GalleryObjectStorage,
  GalleryAtomicMutation,
  GalleryRepository,
  GalleryServiceClock,
  GalleryServiceIds,
  GalleryTokenProvider,
  StoredGalleryPhoto,
  StoredGallerySubmission,
} from './serviceTypes.ts'
import { GalleryServiceError } from './serviceTypes.ts'
import { isSimpleV1GalleryPhotoPublic } from './simpleV1PublicPolicy.ts'
import { fingerprintGalleryUploadRequest } from './uploadRequestFingerprint.ts'
import { assertGalleryPhotoTransition, planGalleryMetadataUpdate } from './stateMachine.ts'
import type {
  GalleryAuditAction,
  GalleryPhotoMetadata,
  GalleryPublicPhoto,
  GalleryUploadPolicy,
  GalleryUploadSource,
} from './types.ts'

export interface GalleryServiceDependencies {
  repository: GalleryRepository
  objects: GalleryObjectStorage
  imageValidator: GalleryImageValidator
  imageProcessor: GalleryImageDerivativeProcessor
  clock: GalleryServiceClock
  ids: GalleryServiceIds
  tokens: GalleryTokenProvider
  uploadPolicy?: GalleryUploadPolicy
}

export interface CreateGalleryDraftInput {
  expectedPhotoCount: number
  uploaderNickname?: string
  adminId?: string
}

export interface GalleryDraftResult {
  submission: StoredGallerySubmission
  uploadToken: string | null
}

export interface UploadGalleryPhotoInput {
  submissionId: string
  uploadToken?: string
  adminId?: string
  idempotencyKey: string
  metadata: GalleryPhotoMetadata
  image: GalleryImageInput
}

export interface GalleryMaintenanceResult {
  processed: string[]
  failed: Array<{ id: string; code: string }>
}

export interface SimpleV1PublicPhotoMetadata {
  photoId: string
  takenDate: string
  photographerName: string
  stadium: string | null
  description: string | null
  publishedAt: string
  activeVersion: number
}

export type SimpleV1PublicPhotoMediaVariant = 'display' | 'thumbnail'

const SIMPLE_V1_PHOTO_ID = /^photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const SIMPLE_V1_ATTEMPT_ID = /^attempt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const SIMPLE_V1_DISPLAY_MAX_BYTES = 20 * 1024 * 1024
const SIMPLE_V1_THUMBNAIL_MAX_BYTES = 4 * 1024 * 1024

export class GalleryService {
  readonly #repository: GalleryRepository
  readonly #objects: GalleryObjectStorage
  readonly #validator: GalleryImageValidator
  readonly #processor: GalleryImageDerivativeProcessor
  readonly #clock: GalleryServiceClock
  readonly #ids: GalleryServiceIds
  readonly #tokens: GalleryTokenProvider
  readonly #policy: GalleryUploadPolicy

  constructor(dependencies: GalleryServiceDependencies) {
    this.#repository = dependencies.repository
    this.#objects = dependencies.objects
    this.#validator = dependencies.imageValidator
    this.#processor = dependencies.imageProcessor
    this.#clock = dependencies.clock
    this.#ids = dependencies.ids
    this.#tokens = dependencies.tokens
    this.#policy = dependencies.uploadPolicy ?? DEFAULT_GALLERY_UPLOAD_POLICY
  }

  async createFanDraft(input: CreateGalleryDraftInput): Promise<GalleryDraftResult> {
    if (!Number.isInteger(input.expectedPhotoCount) || input.expectedPhotoCount < 1
      || input.expectedPhotoCount > this.#policy.fanMaxPhotosPerSubmission) {
      throw new GalleryServiceError('INVALID_PHOTO_COUNT', 'Fan drafts require 1 to 10 photos.')
    }
    return this.#createDraft('fan', input)
  }

  async createAdminDraft(input: CreateGalleryDraftInput): Promise<GalleryDraftResult> {
    if (!input.adminId || !Number.isInteger(input.expectedPhotoCount) || input.expectedPhotoCount < 1) {
      throw new GalleryServiceError('INVALID_ADMIN_DRAFT', 'An admin and a positive photo count are required.')
    }
    return this.#createDraft('admin', input)
  }

  async uploadPhoto(input: UploadGalleryPhotoInput): Promise<StoredGalleryPhoto> {
    if (!input.idempotencyKey.trim()) throw new GalleryServiceError('IDEMPOTENCY_REQUIRED', 'An idempotency key is required.')
    const submission = await this.#requireSubmission(input.submissionId)
    await this.#authorizeUpload(submission, input.uploadToken, input.adminId)
    this.#assertDraftAcceptsUpload(submission)
    this.#validateMetadata(input.metadata)

    const basicValidation = validateGalleryFile({
      size: input.image.bytes.byteLength,
      mimeType: input.image.declaredMimeType,
      isAnimated: input.image.declaredMimeType === 'image/webp' ? false : undefined,
    }, this.#policy)
    if (!basicValidation.valid) {
      throw new GalleryServiceError(basicValidation.issues[0]?.code ?? 'INVALID_IMAGE', 'Image policy validation failed.')
    }

    let validated
    try {
      validated = await this.#validator.validate({
        requestId: this.#ids.next('attempt'),
        input: input.image,
      })
    } catch (error) {
      throw new GalleryServiceError('IMAGE_VALIDATION_FAILED', 'Image content validation failed.', { cause: error })
    }
    if (validated.detectedMimeType !== input.image.declaredMimeType || validated.isAnimated !== false) {
      throw new GalleryServiceError('IMAGE_CONTENT_MISMATCH', 'Declared and detected image content do not match.')
    }

    const normalizedMetadata = this.#normalizeMetadata(input.metadata)
    const uploadRequestHash = await fingerprintGalleryUploadRequest({
      submissionId: submission.id,
      contentSha256: validated.sha256,
      detectedMimeType: validated.detectedMimeType,
      byteSize: input.image.bytes.byteLength,
      width: validated.width,
      height: validated.height,
      orientation: validated.orientation,
      metadata: normalizedMetadata,
    })
    const duplicate = await this.#repository.findUploadedPhoto(input.submissionId, input.idempotencyKey)
    if (duplicate) return this.#verifyAuthoritativeUpload(duplicate, uploadRequestHash)

    const now = this.#now()
    const photoId = this.#ids.next('photo')
    const originalKey = `originals/${submission.id}/${photoId}/${this.#ids.next('object')}`
    const photo: StoredGalleryPhoto = {
      id: photoId,
      submissionId: submission.id,
      source: submission.source,
      sortOrder: submission.photoCount,
      status: 'uploading',
      metadata: normalizedMetadata,
      pendingPhotographerName: null,
      originalObjectKey: originalKey,
      originalSha256: validated.sha256,
      originalMimeType: validated.detectedMimeType,
      originalBytes: input.image.bytes.byteLength,
      originalOrientation: validated.orientation,
      activeDisplayObjectKey: null,
      activeThumbnailObjectKey: null,
      activeVersion: 0,
      processingVersion: null,
      processingAttemptId: null,
      processingStartedAt: null,
      reviewerId: null,
      reviewedAt: null,
      publishedAt: null,
      rejectedAt: null,
      purgeAfter: null,
      hiddenAt: null,
      deletingAt: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
      width: validated.width,
      height: validated.height,
      revision: 0,
      uploadIdempotencyKey: input.idempotencyKey,
      uploadRequestHash,
      processingErrorCode: null,
      lastMutationId: null,
    }

    await this.#objects.put(originalKey, input.image.bytes, {
      privacy: 'private-original',
      fakeProcessing: 'not-processed',
    })
    const mutation = this.#mutation([{
      action: 'photo.uploaded', actorType: submission.source, actorId: input.adminId ?? null,
      submissionId: submission.id, photoId: photo.id, idempotencyKey: input.idempotencyKey,
    }])
    let inserted
    try {
      inserted = await this.#repository.insertPhotoAndIncrement(
        photo,
        submission.revision,
        submission.source === 'fan' ? this.#policy.fanMaxPhotosPerSubmission : null,
        submission.source === 'fan' ? this.#policy.fanMaxSubmissionBytes : null,
        mutation,
      )
    } catch (error) {
      let committed: StoredGalleryPhoto | null = null
      try {
        committed = await this.#repository.findUploadedPhoto(input.submissionId, input.idempotencyKey)
      } catch {
        // A failed authoritative read cannot prove that the D1 mutation rolled back.
      }
      if (committed) {
        return this.#verifyAuthoritativeUpload(committed, uploadRequestHash)
      }
      if (error instanceof GalleryServiceError) throw error
      throw new GalleryServiceError('PHOTO_RECORD_FAILED', 'Original was stored but its record could not be committed.', {
        retryable: true,
        cause: error,
      })
    }

    if (!inserted.applied) {
      const racedDuplicate = await this.#repository.findUploadedPhoto(input.submissionId, input.idempotencyKey)
      if (racedDuplicate) return this.#verifyAuthoritativeUpload(racedDuplicate, uploadRequestHash)
      throw new GalleryServiceError('SUBMISSION_CONFLICT', 'The submission changed while uploading.', { retryable: true })
    }

    return photo
  }

  async finalizeFanSubmission(submissionId: string, uploadToken: string): Promise<StoredGallerySubmission> {
    const submission = await this.#requireSubmission(submissionId)
    if (submission.source !== 'fan') throw new GalleryServiceError('WRONG_SUBMISSION_SOURCE', 'This is not a fan submission.')
    await this.#authorizeUpload(submission, uploadToken, undefined)
    if (submission.photoCount !== submission.expectedPhotoCount) {
      throw new GalleryServiceError('PHOTO_COUNT_MISMATCH', 'All expected photos must be uploaded before finalizing.')
    }
    const now = this.#now()
    const finalized = await this.#repository.finalizeSubmissionIfRevision(
      submission.id,
      submission.revision,
      now,
      this.#mutation([{
        action: 'submission.finalized', actorType: 'fan', actorId: null,
        submissionId: submission.id, photoId: null, idempotencyKey: null,
      }]),
    )
    if (!finalized.applied) throw new GalleryServiceError('FINALIZE_CONFLICT', 'Submission finalization conflicted.', { retryable: true })
    return finalized.value
  }

  async approvePhoto(photoId: string, adminId: string, idempotencyKey: string): Promise<StoredGalleryPhoto> {
    return this.#startAndCompleteProcessing(photoId, adminId, idempotencyKey, ['pending'])
  }

  async directPublishAdminPhoto(photoId: string, adminId: string, idempotencyKey: string): Promise<StoredGalleryPhoto> {
    const photo = await this.#requirePhoto(photoId)
    if (photo.source !== 'admin') throw new GalleryServiceError('ADMIN_SOURCE_REQUIRED', 'Direct publish is only for admin uploads.')
    return this.#startAndCompleteProcessing(photoId, adminId, idempotencyKey, ['uploading'])
  }

  async retryProcessing(photoId: string, adminId: string, idempotencyKey: string): Promise<StoredGalleryPhoto> {
    return this.#startAndCompleteProcessing(photoId, adminId, idempotencyKey, ['processing_failed'])
  }

  async rejectPhoto(photoId: string, adminId: string, idempotencyKey: string): Promise<StoredGalleryPhoto> {
    const repeated = await this.#idempotentPhoto('photo.rejected', idempotencyKey, adminId)
    if (repeated) return repeated
    const photo = await this.#requirePhoto(photoId)
    const now = this.#now()
    const result = await this.#repository.updatePhotoIfRevision(photo.id, photo.revision, ['pending', 'processing_failed'], {
      status: 'rejected', reviewerId: adminId, reviewedAt: now, rejectedAt: now,
      purgeAfter: calculateRejectedPurgeAt(now, this.#policy.rejectedRetentionDays), updatedAt: now,
    }, this.#mutation([{
      action: 'photo.rejected', actorType: 'admin', actorId: adminId,
      submissionId: photo.submissionId, photoId: photo.id, idempotencyKey,
    }]))
    if (!result.applied) throw new GalleryServiceError('REVIEW_CONFLICT', 'The photo was already reviewed.', { retryable: false })
    return result.value
  }

  async updatePhotoMetadata(
    photoId: string,
    adminId: string,
    idempotencyKey: string,
    metadata: GalleryPhotoMetadata,
  ): Promise<StoredGalleryPhoto> {
    const repeated = await this.#idempotentPhoto('photo.metadata_updated', idempotencyKey, adminId)
    if (repeated) return repeated
    this.#validateMetadata(metadata)
    const photo = await this.#requirePhoto(photoId)
    const normalized = this.#normalizeMetadata(metadata)
    const plan = planGalleryMetadataUpdate(photo, normalized)
    if (!plan.requiresReprocessing) {
      const changed = await this.#repository.updatePhotoIfRevision(photo.id, photo.revision, [photo.status], {
        metadata: normalized, updatedAt: this.#now(),
      }, this.#mutation([{
        action: 'photo.metadata_updated', actorType: 'admin', actorId: adminId,
        submissionId: photo.submissionId, photoId: photo.id, idempotencyKey,
      }]))
      if (!changed.applied) throw new GalleryServiceError('METADATA_CONFLICT', 'The photo changed while editing.', { retryable: true })
      return changed.value
    }

    const stagedMetadata = { ...normalized, photographerName: photo.metadata.photographerName }
    const staged = await this.#repository.updatePhotoIfRevision(photo.id, photo.revision, ['approved'], {
      metadata: stagedMetadata,
      pendingPhotographerName: plan.stagedPhotographerName,
      updatedAt: this.#now(),
    }, this.#mutation([{
      action: 'photo.metadata_updated', actorType: 'admin', actorId: adminId,
      submissionId: photo.submissionId, photoId: photo.id, idempotencyKey,
    }]))
    if (!staged.applied) throw new GalleryServiceError('METADATA_CONFLICT', 'The photo changed while editing.', { retryable: true })
    return this.#startAndCompleteProcessing(photo.id, adminId, `${idempotencyKey}:process`, ['approved'])
  }

  async hidePhoto(photoId: string, adminId: string, idempotencyKey: string): Promise<StoredGalleryPhoto> {
    const repeated = await this.#idempotentPhoto('photo.hidden', idempotencyKey, adminId)
    if (repeated) return repeated
    const photo = await this.#requirePhoto(photoId)
    const now = this.#now()
    const changed = await this.#repository.updatePhotoIfRevision(photo.id, photo.revision, ['approved', 'processing_failed'], {
      status: 'hidden', hiddenAt: now, purgeAfter: null, updatedAt: now,
    }, this.#mutation([{
      action: 'photo.hidden', actorType: 'admin', actorId: adminId,
      submissionId: photo.submissionId, photoId: photo.id, idempotencyKey,
    }]))
    if (!changed.applied) throw new GalleryServiceError('HIDE_CONFLICT', 'The photo cannot be hidden from its current state.')
    return changed.value
  }

  async deletePhoto(photoId: string, actorId: string | null, idempotencyKey: string): Promise<StoredGalleryPhoto> {
    let photo = await this.#requirePhoto(photoId)
    if (photo.status === 'deleted') return photo
    if (photo.status !== 'deleting') {
      assertGalleryPhotoTransition(photo.status, 'deleting')
      const marked = await this.#repository.updatePhotoIfRevision(photo.id, photo.revision, [photo.status], {
        status: 'deleting', deletingAt: this.#now(), updatedAt: this.#now(),
      }, this.#mutation([{
        action: 'photo.delete_requested', actorType: actorId ? 'admin' : 'system', actorId,
        submissionId: photo.submissionId, photoId: photo.id, idempotencyKey,
      }]))
      if (!marked.applied) throw new GalleryServiceError('DELETE_CONFLICT', 'The photo changed before deletion.', { retryable: true })
      photo = marked.value
    }

    const keys = [photo.originalObjectKey, photo.activeDisplayObjectKey, photo.activeThumbnailObjectKey]
      .filter((key): key is string => key !== null)
    try {
      for (const key of keys) await this.#objects.delete(key)
    } catch (error) {
      throw new GalleryServiceError('OBJECT_CLEANUP_FAILED', 'Deletion is recorded and object cleanup can be retried.', {
        retryable: true,
        cause: error,
      })
    }
    const now = this.#now()
    const deleted = await this.#repository.updatePhotoIfRevision(photo.id, photo.revision, ['deleting'], {
      status: 'deleted', deletedAt: now, updatedAt: now,
    }, this.#mutation([{
      action: 'photo.deleted', actorType: actorId ? 'admin' : 'system', actorId,
      submissionId: photo.submissionId, photoId: photo.id, idempotencyKey: `${idempotencyKey}:complete`,
    }]))
    if (!deleted.applied) throw new GalleryServiceError('DELETE_CONFLICT', 'Deletion completion conflicted.', { retryable: true })
    return deleted.value
  }

  async cleanupRejected(): Promise<GalleryMaintenanceResult> {
    return this.#cleanupPhotos(await this.#repository.listRejectedDue(this.#now()), 'rejected-cleanup')
  }

  async cleanupExpiredDrafts(): Promise<GalleryMaintenanceResult> {
    const result: GalleryMaintenanceResult = { processed: [], failed: [] }
    for (const submission of await this.#repository.listExpiredDrafts(this.#now())) {
      try {
        const photos = await this.#repository.listPhotosBySubmission(submission.id)
        for (const photo of photos) await this.deletePhoto(photo.id, null, `draft-cleanup:${submission.id}:${photo.id}`)
        const current = await this.#requireSubmission(submission.id)
        const updated = await this.#repository.updateSubmissionIfRevision(
          current.id,
          current.revision,
          { status: 'expired' },
          this.#mutation([]),
        )
        if (!updated.applied) throw new GalleryServiceError('DRAFT_CLEANUP_CONFLICT', 'Draft cleanup conflicted.', { retryable: true })
        result.processed.push(submission.id)
      } catch (error) {
        result.failed.push({ id: submission.id, code: this.#errorCode(error) })
      }
    }
    return result
  }

  async getPublicPhoto(photoId: string): Promise<GalleryPublicPhoto | null> {
    const photo = await this.#requirePhoto(photoId)
    return toPublicGalleryPhoto(photo, { width: photo.width, height: photo.height }, (key) => `/gallery-media/${encodeURIComponent(key)}`)
  }

  async listSimpleV1PublicPhotos(limit: number): Promise<readonly Readonly<SimpleV1PublicPhotoMetadata>[]> {
    const photos = await this.#repository.listApprovedPublicPhotos(limit)
    return Object.freeze(photos.flatMap((photo) => {
      const projected = toSimpleV1PublicPhotoMetadata(photo)
      return projected ? [projected] : []
    }))
  }

  async getSimpleV1PublicPhotoMedia(
    photoId: string,
    version: number,
    variant: SimpleV1PublicPhotoMediaVariant,
  ): Promise<ArrayBuffer | null> {
    if (!SIMPLE_V1_PHOTO_ID.test(photoId)
      || !Number.isSafeInteger(version)
      || version < 1
      || (variant !== 'display' && variant !== 'thumbnail')) return null

    const first = await this.#repository.getPhoto(photoId)
    const objectKey = selectSimpleV1PublicDerivativeKey(first, photoId, version, variant)
    if (!objectKey) return null

    const bytes = await this.#objects.get(objectKey)
    if (!bytes || !isSafeWebPDerivative(bytes, variant)) return null

    const second = await this.#repository.getPhoto(photoId)
    if (selectSimpleV1PublicDerivativeKey(second, photoId, version, variant) !== objectKey) return null
    return bytes
  }

  async #createDraft(source: GalleryUploadSource, input: CreateGalleryDraftInput): Promise<GalleryDraftResult> {
    const token = source === 'fan' ? this.#tokens.create() : null
    const nowDate = this.#clock.now()
    const now = nowDate.toISOString()
    const submission: StoredGallerySubmission = {
      id: this.#ids.next('submission'), source, status: 'draft',
      uploaderNickname: input.uploaderNickname?.trim() || null,
      uploadTokenExpiresAt: token
        ? new Date(nowDate.getTime() + this.#policy.uploadTokenTtlSeconds * 1000).toISOString()
        : null,
      draftExpiresAt: new Date(nowDate.getTime() + this.#policy.draftTtlSeconds * 1000).toISOString(),
      photoCount: 0, totalBytes: 0, createdAt: now, finalizedAt: null,
      expectedPhotoCount: input.expectedPhotoCount,
      uploadTokenHash: token ? await this.#tokens.hash(token) : null,
      uploadTokenConsumedAt: null, revision: 0,
      lastMutationId: null,
    }
    await this.#repository.createSubmission(submission, this.#mutation([{
      action: 'submission.created', actorType: source, actorId: input.adminId ?? null,
      submissionId: submission.id, photoId: null, idempotencyKey: null,
    }]))
    return { submission, uploadToken: token }
  }

  async #startAndCompleteProcessing(
    photoId: string,
    adminId: string,
    idempotencyKey: string,
    allowedStatuses: readonly StoredGalleryPhoto['status'][],
  ): Promise<StoredGalleryPhoto> {
    const repeated = await this.#idempotentPhoto('photo.approved', idempotencyKey, adminId)
    if (repeated) return repeated
    let photo = await this.#requirePhoto(photoId)
    const attemptId = this.#ids.next('attempt')
    const nextVersion = photo.activeVersion + 1
    const startedAt = this.#now()
    const claimed = await this.#repository.updatePhotoIfRevision(photo.id, photo.revision, allowedStatuses, {
      status: 'processing', processingVersion: nextVersion, processingAttemptId: attemptId,
      processingStartedAt: startedAt, processingErrorCode: null,
      reviewerId: adminId, reviewedAt: startedAt, updatedAt: startedAt,
    }, this.#mutation([{
      action: 'photo.processing_started', actorType: 'admin', actorId: adminId,
      submissionId: photo.submissionId, photoId: photo.id, idempotencyKey: `${idempotencyKey}:started`,
    }]))
    if (!claimed.applied) throw new GalleryServiceError('PROCESSING_CONFLICT', 'Another operation already claimed this photo.', { retryable: true })
    photo = claimed.value

    // Attempt-scoped keys prevent a stale worker from overwriting or deleting a newer
    // attempt that is producing the same logical version after recovery.
    const displayKey = `derived/${photo.id}/v${nextVersion}/${attemptId}/display.webp`
    const thumbnailKey = `derived/${photo.id}/v${nextVersion}/${attemptId}/thumbnail.webp`
    let approvedCompletionAmbiguous = false
    try {
      const original = await this.#objects.get(photo.originalObjectKey)
      if (!original) throw new Error('Private original is missing.')
      const photographerName = photo.pendingPhotographerName ?? photo.metadata.photographerName
      const input: GalleryImageInput = {
        bytes: original,
        declaredMimeType: photo.originalMimeType,
        originalFilename: 'private-original',
      }
      const rendered = await this.#processor.process({
        requestId: attemptId,
        input,
        photographerName,
      })
      this.#assertProcessedSourceMatchesOriginal(photo, rendered.source)
      await this.#objects.put(displayKey, rendered.display.bytes, { processing: 'derived-display' })
      await this.#objects.put(thumbnailKey, rendered.thumbnail.bytes, { processing: 'derived-thumbnail' })

      const current = await this.#requirePhoto(photo.id)
      if (current.processingAttemptId !== attemptId) {
        await this.#safeDeleteObject(displayKey)
        await this.#safeDeleteObject(thumbnailKey)
        throw new GalleryServiceError('STALE_PROCESSING_RESULT', 'A newer processing attempt superseded this result.', { retryable: false })
      }
      const completedAt = this.#now()
      const approvalMutation = this.#mutation([
        {
          action: 'photo.processing_succeeded', actorType: 'admin', actorId: adminId,
          submissionId: photo.submissionId, photoId: photo.id, idempotencyKey: `${idempotencyKey}:success`,
        },
        {
          action: 'photo.approved', actorType: 'admin', actorId: adminId,
          submissionId: photo.submissionId, photoId: photo.id, idempotencyKey,
        },
      ])
      let completed
      try {
        completed = await this.#repository.updatePhotoIfRevision(current.id, current.revision, ['processing'], {
          status: 'approved',
          metadata: current.pendingPhotographerName
            ? { ...current.metadata, photographerName: current.pendingPhotographerName }
            : current.metadata,
          pendingPhotographerName: null,
          activeDisplayObjectKey: displayKey,
          purgeAfter: null,
          activeThumbnailObjectKey: thumbnailKey,
          activeVersion: nextVersion,
          processingVersion: null,
          processingAttemptId: null,
          processingStartedAt: null,
          processingErrorCode: null,
          publishedAt: current.publishedAt ?? completedAt,
          updatedAt: completedAt,
        }, approvalMutation)
      } catch (error) {
        let committed: StoredGalleryPhoto | null = null
        try {
          committed = await this.#repository.getPhoto(current.id)
        } catch {
          // A failed authoritative read cannot prove that the D1 mutation rolled back.
        }
        if (committed && isExactApprovedCompletion(
          committed,
          current,
          approvalMutation.id,
          displayKey,
          thumbnailKey,
          nextVersion,
          completedAt,
        )) return committed
        approvedCompletionAmbiguous = true
        throw new GalleryServiceError(
          'PUBLISH_OUTCOME_UNKNOWN',
          'Derivatives were stored but the approval outcome could not be confirmed.',
          { retryable: false, cause: error },
        )
      }
      if (!completed.applied) {
        await this.#safeDeleteObject(displayKey)
        await this.#safeDeleteObject(thumbnailKey)
        throw new GalleryServiceError('PUBLISH_CONFLICT', 'Derivatives were created but version switching conflicted.', { retryable: true })
      }
      return completed.value
    } catch (error) {
      if (approvedCompletionAmbiguous) throw error
      await this.#safeDeleteObject(displayKey)
      await this.#safeDeleteObject(thumbnailKey)
      const current = await this.#requirePhoto(photo.id)
      if (current.processingAttemptId === attemptId && current.status === 'processing') {
        await this.#repository.updatePhotoIfRevision(current.id, current.revision, ['processing'], {
          status: 'processing_failed', processingErrorCode: this.#errorCode(error), updatedAt: this.#now(),
        }, this.#mutation([{
          action: 'photo.processing_failed', actorType: 'admin', actorId: adminId,
          submissionId: photo.submissionId, photoId: photo.id, idempotencyKey: `${idempotencyKey}:failed`,
        }]))
      }
      if (error instanceof GalleryServiceError) throw error
      throw new GalleryServiceError('IMAGE_PROCESSING_FAILED', 'Image processing failed; any previous public version remains active.', {
        retryable: true,
        cause: error,
      })
    }
  }

  async #cleanupPhotos(photos: StoredGalleryPhoto[], prefix: string): Promise<GalleryMaintenanceResult> {
    const result: GalleryMaintenanceResult = { processed: [], failed: [] }
    for (const photo of photos) {
      try {
        await this.deletePhoto(photo.id, null, `${prefix}:${photo.id}`)
        result.processed.push(photo.id)
      } catch (error) {
        result.failed.push({ id: photo.id, code: this.#errorCode(error) })
      }
    }
    return result
  }

  async #authorizeUpload(
    submission: StoredGallerySubmission,
    token: string | undefined,
    adminId: string | undefined,
  ): Promise<void> {
    if (submission.source === 'admin') {
      if (!adminId) throw new GalleryServiceError('ADMIN_REQUIRED', 'Admin identity is required.')
      return
    }
    if (!token || !submission.uploadTokenHash || !submission.uploadTokenExpiresAt
      || submission.uploadTokenConsumedAt
      || isGalleryUploadTokenExpired(submission.uploadTokenExpiresAt, this.#clock.now())
      || await this.#tokens.hash(token) !== submission.uploadTokenHash) {
      throw new GalleryServiceError('UPLOAD_TOKEN_INVALID', 'The upload token is invalid, expired, or already consumed.')
    }
  }

  #assertDraftAcceptsUpload(submission: StoredGallerySubmission): void {
    if (!['draft', 'uploading'].includes(submission.status)) {
      throw new GalleryServiceError('SUBMISSION_NOT_UPLOADABLE', 'This submission no longer accepts uploads.')
    }
    if (isGalleryUploadTokenExpired(submission.draftExpiresAt, this.#clock.now())) {
      throw new GalleryServiceError('DRAFT_EXPIRED', 'This upload draft has expired.')
    }
  }

  #validateMetadata(metadata: GalleryPhotoMetadata): void {
    if (!isValidGalleryTakenDate(metadata.takenDate) || !metadata.photographerName.trim()) {
      throw new GalleryServiceError('INVALID_METADATA', 'Taken date and photographer are required.')
    }
  }

  #normalizeMetadata(metadata: GalleryPhotoMetadata): GalleryPhotoMetadata {
    return {
      takenDate: metadata.takenDate,
      photographerName: metadata.photographerName.trim(),
      stadium: metadata.stadium?.trim() || null,
      description: metadata.description?.trim() || null,
    }
  }

  async #verifyAuthoritativeUpload(photo: StoredGalleryPhoto, requestHash: string): Promise<StoredGalleryPhoto> {
    let authoritativeHash: string
    try {
      this.#validateMetadata(photo.metadata)
      const normalized = this.#normalizeMetadata(photo.metadata)
      if (normalized.takenDate !== photo.metadata.takenDate
        || normalized.photographerName !== photo.metadata.photographerName
        || normalized.stadium !== photo.metadata.stadium
        || normalized.description !== photo.metadata.description) {
        throw new TypeError('Authoritative upload metadata is not canonical.')
      }
      authoritativeHash = await fingerprintGalleryUploadRequest({
        submissionId: photo.submissionId,
        contentSha256: photo.originalSha256,
        detectedMimeType: photo.originalMimeType,
        byteSize: photo.originalBytes,
        width: photo.width,
        height: photo.height,
        orientation: photo.originalOrientation,
        metadata: normalized,
      })
    } catch (error) {
      throw new GalleryServiceError('PHOTO_RECORD_FAILED', 'The authoritative upload record could not be verified.', {
        retryable: true,
        cause: error,
      })
    }
    if (photo.uploadRequestHash !== authoritativeHash) {
      throw new GalleryServiceError('PHOTO_RECORD_FAILED', 'The authoritative upload record could not be verified.', {
        retryable: true,
      })
    }
    if (authoritativeHash !== requestHash) {
      throw new GalleryServiceError('IDEMPOTENCY_CONFLICT', 'The idempotency key was already used for another upload.')
    }
    return photo
  }

  #assertProcessedSourceMatchesOriginal(
    photo: StoredGalleryPhoto,
    source: GalleryValidatedImage,
  ): void {
    if (source.sha256 !== photo.originalSha256
      || source.detectedMimeType !== photo.originalMimeType
      || source.width !== photo.width
      || source.height !== photo.height
      || source.orientation !== photo.originalOrientation
      || source.isAnimated !== false) {
      throw new GalleryServiceError(
        'IMAGE_SOURCE_MISMATCH',
        'Processed source does not match the validated private original.',
        { retryable: false },
      )
    }
  }

  async #idempotentPhoto(action: GalleryAuditAction, key: string, actorId: string): Promise<StoredGalleryPhoto | null> {
    const event = await this.#repository.findAuditByIdempotency(action, key, actorId)
    return event?.photoId ? this.#repository.getPhoto(event.photoId) : null
  }

  #mutation(events: Array<{
    action: GalleryAuditAction
    actorType: 'fan' | 'admin' | 'system'
    actorId: string | null
    submissionId: string | null
    photoId: string | null
    idempotencyKey: string | null
  }>): GalleryAtomicMutation {
    const createdAt = this.#now()
    return {
      id: this.#ids.next('mutation'),
      auditEvents: events.map((event) => ({
        id: this.#ids.next('audit'), ...event, requestId: null, details: {}, createdAt,
      })),
    }
  }

  async #requireSubmission(id: string): Promise<StoredGallerySubmission> {
    const submission = await this.#repository.getSubmission(id)
    if (!submission) throw new GalleryServiceError('SUBMISSION_NOT_FOUND', 'Submission not found.')
    return submission
  }

  async #requirePhoto(id: string): Promise<StoredGalleryPhoto> {
    const photo = await this.#repository.getPhoto(id)
    if (!photo) throw new GalleryServiceError('PHOTO_NOT_FOUND', 'Photo not found.')
    return photo
  }

  async #safeDeleteObject(key: string): Promise<void> {
    try { await this.#objects.delete(key) } catch { /* orphan cleanup is retried by maintenance */ }
  }

  #now(): string { return this.#clock.now().toISOString() }

  #errorCode(error: unknown): string {
    return error instanceof GalleryServiceError ? error.code : 'UNEXPECTED_ERROR'
  }
}

function toSimpleV1PublicPhotoMetadata(photo: StoredGalleryPhoto): Readonly<SimpleV1PublicPhotoMetadata> | null {
  try {
    if (!isSimpleV1GalleryPhotoPublic(photo)
      || !isSafePublicText(photo.id, 1, 128)
      || !photo.metadata
      || !isValidGalleryTakenDate(photo.metadata.takenDate)
      || !isSafePublicText(photo.metadata.photographerName, 1, 100)
      || !isSafeNullablePublicText(photo.metadata.stadium, 120)
      || !isSafeNullablePublicText(photo.metadata.description, 1000)
      || typeof photo.publishedAt !== 'string') return null
    return Object.freeze({
      photoId: photo.id,
      takenDate: photo.metadata.takenDate,
      photographerName: photo.metadata.photographerName,
      stadium: photo.metadata.stadium,
      description: photo.metadata.description,
      publishedAt: photo.publishedAt,
      activeVersion: photo.activeVersion,
    })
  } catch {
    return null
  }
}

export function selectSimpleV1PublicDerivativeKey(
  photo: StoredGalleryPhoto | null,
  photoId: string,
  version: number,
  variant: SimpleV1PublicPhotoMediaVariant,
): string | null {
  try {
    if (!photo
      || photo.id !== photoId
      || photo.activeVersion !== version
      || !isSimpleV1GalleryPhotoPublic(photo)) return null
    const objectKey = variant === 'display' ? photo.activeDisplayObjectKey : photo.activeThumbnailObjectKey
    if (typeof objectKey !== 'string') return null
    const segments = objectKey.split('/')
    if (segments.length !== 5
      || segments[0] !== 'derived'
      || segments[1] !== photoId
      || segments[2] !== `v${version}`
      || !SIMPLE_V1_ATTEMPT_ID.test(segments[3] ?? '')
      || segments[4] !== `${variant}.webp`) return null
    return objectKey
  } catch {
    return null
  }
}

export function isSafeWebPDerivative(bytes: ArrayBuffer, variant: SimpleV1PublicPhotoMediaVariant): boolean {
  const maximumBytes = variant === 'display' ? SIMPLE_V1_DISPLAY_MAX_BYTES : SIMPLE_V1_THUMBNAIL_MAX_BYTES
  if (bytes.byteLength < 12 || bytes.byteLength > maximumBytes) return false
  const header = new Uint8Array(bytes, 0, 12)
  return header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46
    && header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50
}

function isSafeNullablePublicText(value: unknown, maximumLength: number): value is string | null {
  return value === null || isSafePublicText(value, 1, maximumLength)
}

function isSafePublicText(value: unknown, minimumLength: number, maximumLength: number): value is string {
  return typeof value === 'string'
    && value === value.trim()
    && value.length >= minimumLength
    && value.length <= maximumLength
    && !/[\u0000-\u001f\u007f]/u.test(value)
}


function isExactApprovedCompletion(
  committed: Readonly<StoredGalleryPhoto>,
  previous: Readonly<StoredGalleryPhoto>,
  mutationId: string,
  displayKey: string,
  thumbnailKey: string,
  version: number,
  completedAt: string,
): boolean {
  const photographerName = previous.pendingPhotographerName ?? previous.metadata.photographerName
  return committed.id === previous.id
    && committed.submissionId === previous.submissionId
    && committed.source === previous.source
    && committed.sortOrder === previous.sortOrder
    && committed.status === 'approved'
    && committed.metadata.takenDate === previous.metadata.takenDate
    && committed.metadata.photographerName === photographerName
    && committed.metadata.stadium === previous.metadata.stadium
    && committed.metadata.description === previous.metadata.description
    && committed.pendingPhotographerName === null
    && committed.originalObjectKey === previous.originalObjectKey
    && committed.originalSha256 === previous.originalSha256
    && committed.originalMimeType === previous.originalMimeType
    && committed.originalBytes === previous.originalBytes
    && committed.originalOrientation === previous.originalOrientation
    && committed.width === previous.width
    && committed.height === previous.height
    && committed.activeDisplayObjectKey === displayKey
    && committed.activeThumbnailObjectKey === thumbnailKey
    && committed.activeVersion === version
    && committed.processingVersion === null
    && committed.processingAttemptId === null
    && committed.processingStartedAt === null
    && committed.processingErrorCode === null
    && committed.reviewerId === previous.reviewerId
    && committed.reviewedAt === previous.reviewedAt
    && committed.publishedAt === (previous.publishedAt ?? completedAt)
    && committed.updatedAt === completedAt
    && committed.revision === previous.revision + 1
    && committed.uploadIdempotencyKey === previous.uploadIdempotencyKey
    && committed.lastMutationId === mutationId
}
