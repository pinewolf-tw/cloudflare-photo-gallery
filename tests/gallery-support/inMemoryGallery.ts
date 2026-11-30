// TEST-ONLY: this module is outside src/ and must never be imported by production code.
import { createHash } from 'node:crypto'
import type {
  GalleryImageDerivativeProcessor,
  GalleryImageValidator,
} from '../../src/gallery/imageProcessor.ts'
import type {
  ConditionalWriteResult,
  GalleryObjectStorage,
  GalleryPhotoPatch,
  GalleryRepository,
  GalleryServiceClock,
  GalleryServiceIds,
  GallerySubmissionPatch,
  GalleryTokenProvider,
  StoredGalleryPhoto,
  StoredGallerySubmission,
} from '../../src/gallery/serviceTypes.ts'
import { GALLERY_PUBLIC_PHOTO_LIST_MAX_LIMIT } from '../../src/gallery/serviceTypes.ts'

const clone = (value) => structuredClone(value)

export class InMemoryGalleryRepository {
  submissions = new Map()
  photos = new Map()
  audits = []
  failNextInsert = false
  throwAfterNextInsertCommit = false
  failNextPhotoUpdate = false
  failPhotoUpdateOnCall = null
  conflictPhotoUpdateOnCall = null
  photoUpdateCalls = 0
  failNextAudit = false

  commitAuditEvents(mutation) {
    if (this.failNextAudit) { this.failNextAudit = false; throw new Error('injected atomic audit failure') }
    for (const event of mutation.auditEvents) {
      if (event.idempotencyKey && this.audits.some((item) =>
        item.action === event.action && item.idempotencyKey === event.idempotencyKey)) continue
      this.audits.push(clone(event))
    }
  }

  async createSubmission(submission, mutation) {
    if (this.submissions.has(submission.id)) throw new Error('duplicate submission')
    this.commitAuditEvents(mutation)
    this.submissions.set(submission.id, { ...clone(submission), lastMutationId: mutation.id })
  }

  async getSubmission(id) {
    const value = this.submissions.get(id)
    return value ? clone(value) : null
  }

  async updateSubmissionIfRevision(id, expectedRevision, patch, mutation) {
    const current = this.submissions.get(id)
    if (!current) throw new Error('missing submission')
    if (current.revision !== expectedRevision) return { applied: false, current: clone(current) }
    this.commitAuditEvents(mutation)
    const next = { ...current, ...clone(patch), revision: current.revision + 1, lastMutationId: mutation.id }
    this.submissions.set(id, next)
    return { applied: true, value: clone(next) }
  }

  async findUploadedPhoto(submissionId, idempotencyKey) {
    const found = [...this.photos.values()].find((photo) =>
      photo.submissionId === submissionId && photo.uploadIdempotencyKey === idempotencyKey)
    return found ? clone(found) : null
  }

  async insertPhotoAndIncrement(photo, expectedRevision, maximumPhotoCount, maximumTotalBytes, mutation) {
    if (this.failNextInsert) { this.failNextInsert = false; throw new Error('injected D1 insert failure') }
    const submission = this.submissions.get(photo.submissionId)
    if (!submission) throw new Error('missing submission')
    if (submission.revision !== expectedRevision) return { applied: false, current: clone(submission) }
    const duplicate = await this.findUploadedPhoto(photo.submissionId, photo.uploadIdempotencyKey)
    if (duplicate) return { applied: false, current: clone(submission) }
    const nextCount = submission.photoCount + 1
    const nextBytes = submission.totalBytes + photo.originalBytes
    if (maximumPhotoCount !== null && nextCount > maximumPhotoCount) throw new Error('photo count exceeded')
    if (maximumTotalBytes !== null && nextBytes > maximumTotalBytes) throw new Error('byte count exceeded')
    this.commitAuditEvents(mutation)
    this.photos.set(photo.id, { ...clone(photo), lastMutationId: mutation.id })
    const next = {
      ...submission,
      status: 'uploading',
      photoCount: nextCount,
      totalBytes: nextBytes,
      revision: submission.revision + 1,
      lastMutationId: mutation.id,
    }
    this.submissions.set(submission.id, next)
    if (this.throwAfterNextInsertCommit) {
      this.throwAfterNextInsertCommit = false
      throw new Error('injected ambiguous D1 insert result after commit')
    }
    return { applied: true, value: clone(next) }
  }

  async finalizeSubmissionIfRevision(id, expectedRevision, finalizedAt, mutation) {
    const submission = this.submissions.get(id)
    if (!submission) throw new Error('missing submission')
    if (submission.revision !== expectedRevision) return { applied: false, current: clone(submission) }
    const photos = [...this.photos.values()].filter((photo) => photo.submissionId === id)
    if (photos.length !== submission.expectedPhotoCount || photos.some((photo) => photo.status !== 'uploading')) {
      return { applied: false, current: clone(submission) }
    }
    this.commitAuditEvents(mutation)
    for (const photo of photos) {
      this.photos.set(photo.id, { ...photo, status: 'pending', updatedAt: finalizedAt, revision: photo.revision + 1, lastMutationId: mutation.id })
    }
    const next = {
      ...submission,
      status: 'pending',
      finalizedAt,
      uploadTokenConsumedAt: finalizedAt,
      revision: submission.revision + 1,
      lastMutationId: mutation.id,
    }
    this.submissions.set(id, next)
    return { applied: true, value: clone(next) }
  }

  async getPhoto(id) {
    const value = this.photos.get(id)
    return value ? clone(value) : null
  }

  async listPhotosBySubmission(submissionId) {
    return [...this.photos.values()]
      .filter((photo) => photo.submissionId === submissionId)
      .sort((left, right) => left.sortOrder - right.sortOrder)
      .map(clone)
  }

  async listApprovedPublicPhotos(limit) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > GALLERY_PUBLIC_PHOTO_LIST_MAX_LIMIT) {
      throw new RangeError(`Public photo list limit must be between 1 and ${GALLERY_PUBLIC_PHOTO_LIST_MAX_LIMIT}.`)
    }
    return [...this.photos.values()]
      .filter((photo) => photo.status === 'approved')
      .sort((left, right) => {
        const publishedOrder = (right.publishedAt ?? '').localeCompare(left.publishedAt ?? '')
        return publishedOrder || right.id.localeCompare(left.id)
      })
      .slice(0, limit)
      .map(clone)
  }

  async updatePhotoIfRevision(id, expectedRevision, allowedStatuses, patch, mutation) {
    this.photoUpdateCalls += 1
    if (this.failPhotoUpdateOnCall === this.photoUpdateCalls) throw new Error('injected D1 update failure')
    if (this.failNextPhotoUpdate) { this.failNextPhotoUpdate = false; throw new Error('injected D1 update failure') }
    const current = this.photos.get(id)
    if (!current) throw new Error('missing photo')
    if (this.conflictPhotoUpdateOnCall === this.photoUpdateCalls) return { applied: false, current: clone(current) }
    if (current.revision !== expectedRevision || !allowedStatuses.includes(current.status)) {
      return { applied: false, current: clone(current) }
    }
    this.commitAuditEvents(mutation)
    const next = { ...current, ...clone(patch), revision: current.revision + 1, lastMutationId: mutation.id }
    this.photos.set(id, next)
    return { applied: true, value: clone(next) }
  }

  async listRejectedDue(now) {
    return [...this.photos.values()]
      .filter((photo) => photo.status === 'rejected' && photo.purgeAfter && photo.purgeAfter <= now)
      .map(clone)
  }

  async listExpiredDrafts(now) {
    return [...this.submissions.values()]
      .filter((submission) => ['draft', 'uploading'].includes(submission.status) && submission.draftExpiresAt <= now)
      .map(clone)
  }

  async findAuditByIdempotency(action, idempotencyKey, actorId) {
    const event = this.audits.find((item) =>
      item.action === action && item.idempotencyKey === idempotencyKey && item.actorId === actorId)
    return event ? clone(event) : null
  }

  async listAudit() { return this.audits.map(clone) }
}

export class InMemoryObjectStorage {
  objects = new Map()
  metadata = new Map()
  failNextPut = false
  failNextDelete = false
  failPutOnCall = null
  failDeleteOnCall = null
  putCalls = []
  deleteCalls = []

  async put(key, bytes, metadata = {}) {
    this.putCalls.push({ key, bytes: bytes.slice(0), metadata: { ...metadata } })
    if (this.failPutOnCall === this.putCalls.length) throw new Error('injected object put failure')
    if (this.failNextPut) { this.failNextPut = false; throw new Error('injected object put failure') }
    this.objects.set(key, bytes.slice(0))
    this.metadata.set(key, { ...metadata })
  }

  async get(key) { return this.objects.get(key)?.slice(0) ?? null }

  async delete(key) {
    this.deleteCalls.push(key)
    if (this.failDeleteOnCall === this.deleteCalls.length) throw new Error('injected object delete failure')
    if (this.failNextDelete) { this.failNextDelete = false; throw new Error('injected object delete failure') }
    this.objects.delete(key)
    this.metadata.delete(key)
  }

  async has(key) { return this.objects.has(key) }
}

function fakeValidatedImage(input) {
  const mime = input.declaredMimeType
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) throw new Error('unsupported fake input')
  return {
    detectedMimeType: mime,
    width: 1600,
    height: 900,
    orientation: 1,
    isAnimated: false,
    sha256: createHash('sha256').update(new Uint8Array(input.bytes)).digest('hex'),
  }
}

export class FakeGalleryImageValidator {
  failValidation = false
  validationCalls = []

  async validate(request) {
    this.validationCalls.push(request)
    if (this.failValidation) throw new Error('injected validation failure')
    return fakeValidatedImage(request.input)
  }
}

export class FakeGalleryImageProcessor {
  static marker = 'FAKE_GALLERY_DERIVATIVE_NOT_SAFELY_PROCESSED:'
  failProcess = false
  processGate = null
  processCalls = []
  sourceOverrides = null

  async process(request) {
    this.processCalls.push(request)
    if (this.processGate) await this.processGate
    if (this.failProcess) throw new Error('injected process failure')
    const make = (kind, width, height) => {
      const text = `${FakeGalleryImageProcessor.marker}${kind}:${request.photographerName}`
      return { bytes: new TextEncoder().encode(text).buffer, mimeType: 'image/webp', width, height }
    }
    return {
      source: { ...fakeValidatedImage(request.input), ...this.sourceOverrides },
      metadataStripped: true,
      watermarkText: `FAKE ONLY © ${request.photographerName} | Photo Gallery`,
      display: make('display', 1600, 900),
      thumbnail: make('thumbnail', 480, 270),
      fake: true,
    }
  }
}

export class MutableClock {
  constructor(value = '2026-01-01T00:00:00.000Z') { this.value = new Date(value) }
  now() { return new Date(this.value) }
  advance(milliseconds) { this.value = new Date(this.value.getTime() + milliseconds) }
}

export class SequentialIds {
  #value = 0
  next(prefix) { this.#value += 1; return `${prefix}-${this.#value}` }
}

export class FakeTokenProvider {
  #value = 0
  create() { this.#value += 1; return `local-test-token-${this.#value}` }
  async hash(token) { return `FAKE_TEST_HASH:${createHash('sha256').update(token).digest('hex')}` }
}

// Compile-time conformance checks for test doubles.
const repositoryCheck: GalleryRepository = new InMemoryGalleryRepository()
const storageCheck: GalleryObjectStorage = new InMemoryObjectStorage()
const validatorCheck: GalleryImageValidator = new FakeGalleryImageValidator()
const processorCheck: GalleryImageDerivativeProcessor = new FakeGalleryImageProcessor()
const clockCheck: GalleryServiceClock = new MutableClock()
const idsCheck: GalleryServiceIds = new SequentialIds()
const tokenCheck: GalleryTokenProvider = new FakeTokenProvider()
void [repositoryCheck, storageCheck, validatorCheck, processorCheck, clockCheck, idsCheck, tokenCheck]
void (null as unknown as ConditionalWriteResult<StoredGalleryPhoto>)
void (null as unknown as GalleryPhotoPatch)
void (null as unknown as GallerySubmissionPatch)
void (null as unknown as StoredGallerySubmission)
