import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { GalleryService } from '../src/gallery/service.ts'
import { GalleryServiceError } from '../src/gallery/serviceTypes.ts'
import { fingerprintGalleryUploadRequest } from '../src/gallery/uploadRequestFingerprint.ts'
import {
  FakeGalleryImageProcessor,
  FakeGalleryImageValidator,
  FakeTokenProvider,
  InMemoryGalleryRepository,
  InMemoryObjectStorage,
  MutableClock,
  SequentialIds,
} from './gallery-support/inMemoryGallery.ts'

const MiB = 1024 * 1024
const metadata = (photographerName = '測試攝影者') => ({
  takenDate: '2026-01-01', photographerName, stadium: '測試球場', description: '測試說明',
})
const image = (size = 64, mime = 'image/jpeg') => ({
  bytes: new Uint8Array(size).fill(42).buffer,
  declaredMimeType: mime,
  originalFilename: 'local-test.jpg',
})

function fixture() {
  const repository = new InMemoryGalleryRepository()
  const objects = new InMemoryObjectStorage()
  const imageProcessor = new FakeGalleryImageProcessor()
  const imageValidator = new FakeGalleryImageValidator()
  const clock = new MutableClock()
  const ids = new SequentialIds()
  const tokens = new FakeTokenProvider()
  const service = new GalleryService({ repository, objects, imageValidator, imageProcessor, clock, ids, tokens })
  return { service, repository, objects, imageValidator, imageProcessor, clock }
}

async function fanDraftAndPhoto(context, overrides = {}) {
  const draft = await context.service.createFanDraft({ expectedPhotoCount: 1 })
  const photo = await context.service.uploadPhoto({
    submissionId: draft.submission.id,
    uploadToken: draft.uploadToken,
    idempotencyKey: overrides.idempotencyKey ?? 'upload-1',
    metadata: overrides.metadata ?? metadata(),
    image: overrides.image ?? image(),
  })
  return { draft, photo }
}

async function pendingPhoto(context) {
  const result = await fanDraftAndPhoto(context)
  await context.service.finalizeFanSubmission(result.draft.submission.id, result.draft.uploadToken)
  return (await context.repository.getPhoto(result.photo.id))
}

async function approvedPhoto(context) {
  const photo = await pendingPhoto(context)
  return context.service.approvePhoto(photo.id, 'admin-a', 'approve-1')
}

test('fan drafts enforce 10 photos and every upload enforces 10 MiB', async () => {
  const context = fixture()
  await assert.rejects(
    context.service.createFanDraft({ expectedPhotoCount: 11 }),
    (error) => error instanceof GalleryServiceError && error.code === 'INVALID_PHOTO_COUNT',
  )
  const draft = await context.service.createFanDraft({ expectedPhotoCount: 1 })
  await assert.rejects(
    context.service.uploadPhoto({
      submissionId: draft.submission.id, uploadToken: draft.uploadToken,
      idempotencyKey: 'large', metadata: metadata(), image: image(10 * MiB + 1),
    }),
    (error) => error.code === 'FILE_TOO_LARGE',
  )
  assert.equal((await context.repository.getSubmission(draft.submission.id)).photoCount, 0)
})

test('fan photos preserve independent metadata and finalize one-by-one into pending', async () => {
  const context = fixture()
  const draft = await context.service.createFanDraft({ expectedPhotoCount: 2, uploaderNickname: 'Fan' })
  const first = await context.service.uploadPhoto({
    submissionId: draft.submission.id, uploadToken: draft.uploadToken,
    idempotencyKey: 'first', metadata: metadata('攝影 A'), image: image(),
  })
  const second = await context.service.uploadPhoto({
    submissionId: draft.submission.id, uploadToken: draft.uploadToken,
    idempotencyKey: 'second', metadata: { ...metadata('攝影 B'), stadium: '另一球場' }, image: image(),
  })
  const finalized = await context.service.finalizeFanSubmission(draft.submission.id, draft.uploadToken)
  assert.equal(finalized.status, 'pending')
  assert.equal((await context.repository.getPhoto(first.id)).metadata.photographerName, '攝影 A')
  assert.equal((await context.repository.getPhoto(second.id)).metadata.stadium, '另一球場')
  const photos = await context.repository.listPhotosBySubmission(draft.submission.id)
  assert.deepEqual(photos.map((item) => item.status), ['pending', 'pending'])
  assert.deepEqual(photos.map((item) => item.sortOrder), [0, 1])
})

test('concurrent duplicate finalize commits exactly once and the loser fails closed', async () => {
  const context = fixture()
  const draft = await context.service.createFanDraft({ expectedPhotoCount: 1 })
  await context.service.uploadPhoto({
    submissionId: draft.submission.id,
    uploadToken: draft.uploadToken,
    idempotencyKey: 'finalize-race-upload',
    metadata: metadata(),
    image: image(),
  })

  const results = await Promise.allSettled([
    context.service.finalizeFanSubmission(draft.submission.id, draft.uploadToken),
    context.service.finalizeFanSubmission(draft.submission.id, draft.uploadToken),
  ])
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
  const rejected = results.find((result) => result.status === 'rejected')
  assert.equal(rejected?.reason?.code, 'FINALIZE_CONFLICT')
  assert.equal((await context.repository.getSubmission(draft.submission.id)).status, 'pending')
  assert.deepEqual((await context.repository.listPhotosBySubmission(draft.submission.id)).map((photo) => photo.status), ['pending'])
  assert.equal((await context.repository.listAudit()).filter((event) => event.action === 'submission.finalized').length, 1)
})

test('upload is idempotent and a partial storage/database failure cannot corrupt earlier photos', async () => {
  const context = fixture()
  const draft = await context.service.createFanDraft({ expectedPhotoCount: 2 })
  const request = {
    submissionId: draft.submission.id, uploadToken: draft.uploadToken,
    idempotencyKey: 'same-upload', metadata: metadata(), image: image(),
  }
  const first = await context.service.uploadPhoto(request)
  const duplicate = await context.service.uploadPhoto(request)
  assert.equal(duplicate.id, first.id)
  assert.equal(duplicate.uploadIdempotencyKey, 'same-upload')
  assert.equal((await context.repository.listPhotosBySubmission(draft.submission.id)).length, 1)

  context.repository.failNextInsert = true
  await assert.rejects(
    context.service.uploadPhoto({ ...request, idempotencyKey: 'failing-upload' }),
    (error) => error.code === 'PHOTO_RECORD_FAILED',
  )
  assert.equal((await context.repository.listPhotosBySubmission(draft.submission.id)).length, 1)
  assert.equal(context.objects.objects.size, 2)
  assert.equal(context.objects.deleteCalls.length, 0)
})

test('upload duplicate replay requires a valid unexpired and unconsumed token', async () => {
  const context = fixture()
  const draft = await context.service.createFanDraft({ expectedPhotoCount: 2 })
  const request = {
    submissionId: draft.submission.id, uploadToken: draft.uploadToken,
    idempotencyKey: 'authorized-duplicate', metadata: metadata(), image: image(),
  }
  const original = await context.service.uploadPhoto(request)
  const mutationBaseline = {
    photoCount: (await context.repository.listPhotosBySubmission(draft.submission.id)).length,
    auditCount: (await context.repository.listAudit()).length,
    validationCalls: context.imageValidator.validationCalls.length,
    putCalls: context.objects.putCalls.length,
    deleteCalls: context.objects.deleteCalls.length,
  }

  for (const uploadToken of ['wrong-token', undefined]) {
    await assert.rejects(
      context.service.uploadPhoto({ ...request, uploadToken }),
      (error) => error.code === 'UPLOAD_TOKEN_INVALID',
    )
  }

  const duplicate = await context.service.uploadPhoto(request)
  assert.equal(duplicate.id, original.id)
  await assert.rejects(
    context.service.uploadPhoto({ ...request, metadata: metadata('Different Photographer') }),
    (error) => error.code === 'IDEMPOTENCY_CONFLICT',
  )
  await assert.rejects(
    context.service.uploadPhoto({ ...request, image: image(128) }),
    (error) => error.code === 'IDEMPOTENCY_CONFLICT',
  )
  assert.deepEqual({
    photoCount: (await context.repository.listPhotosBySubmission(draft.submission.id)).length,
    auditCount: (await context.repository.listAudit()).length,
    putCalls: context.objects.putCalls.length,
    deleteCalls: context.objects.deleteCalls.length,
  }, {
    photoCount: mutationBaseline.photoCount,
    auditCount: mutationBaseline.auditCount,
    putCalls: mutationBaseline.putCalls,
    deleteCalls: mutationBaseline.deleteCalls,
  })

  context.clock.advance(16 * 60 * 1000)
  await assert.rejects(
    context.service.uploadPhoto(request),
    (error) => error.code === 'UPLOAD_TOKEN_INVALID',
  )
  assert.deepEqual({
    photoCount: (await context.repository.listPhotosBySubmission(draft.submission.id)).length,
    auditCount: (await context.repository.listAudit()).length,
    putCalls: context.objects.putCalls.length,
    deleteCalls: context.objects.deleteCalls.length,
  }, {
    photoCount: mutationBaseline.photoCount,
    auditCount: mutationBaseline.auditCount,
    putCalls: mutationBaseline.putCalls,
    deleteCalls: mutationBaseline.deleteCalls,
  })
})

test('finalized submissions cannot replay upload duplicates with a consumed token', async () => {
  const context = fixture()
  const draft = await context.service.createFanDraft({ expectedPhotoCount: 1 })
  const request = {
    submissionId: draft.submission.id, uploadToken: draft.uploadToken,
    idempotencyKey: 'consumed-duplicate', metadata: metadata(), image: image(),
  }
  await context.service.uploadPhoto(request)
  await context.service.finalizeFanSubmission(draft.submission.id, draft.uploadToken)
  const mutationBaseline = {
    photoCount: (await context.repository.listPhotosBySubmission(draft.submission.id)).length,
    auditCount: (await context.repository.listAudit()).length,
    validationCalls: context.imageValidator.validationCalls.length,
    putCalls: context.objects.putCalls.length,
    deleteCalls: context.objects.deleteCalls.length,
  }

  await assert.rejects(
    context.service.uploadPhoto(request),
    (error) => error.code === 'UPLOAD_TOKEN_INVALID',
  )
  assert.deepEqual({
    photoCount: (await context.repository.listPhotosBySubmission(draft.submission.id)).length,
    auditCount: (await context.repository.listAudit()).length,
    validationCalls: context.imageValidator.validationCalls.length,
    putCalls: context.objects.putCalls.length,
    deleteCalls: context.objects.deleteCalls.length,
  }, mutationBaseline)
})

test('upload uses only the validation stage and never invokes derivative processing', async () => {
  const context = fixture()
  const { photo } = await fanDraftAndPhoto(context)
  assert.equal(context.imageValidator.validationCalls.length, 1)
  assert.equal(context.imageValidator.validationCalls[0].input.originalFilename, 'local-test.jpg')
  assert.match(context.imageValidator.validationCalls[0].requestId, /^attempt-/)
  assert.equal(context.imageProcessor.processCalls.length, 0)
  assert.equal(await context.objects.has(photo.originalObjectKey), true)
})

test('service rejects calendar-invalid taken dates before storage', async () => {
  const context = fixture()
  const draft = await context.service.createFanDraft({ expectedPhotoCount: 1 })
  await assert.rejects(
    context.service.uploadPhoto({
      submissionId: draft.submission.id,
      uploadToken: draft.uploadToken,
      idempotencyKey: 'invalid-date',
      metadata: { ...metadata(), takenDate: '2023-02-29' },
      image: image(),
    }),
    (error) => error.code === 'INVALID_METADATA',
  )
  assert.equal((await context.repository.listPhotosBySubmission(draft.submission.id)).length, 0)
})

test('an audit failure atomically prevents the corresponding admin state change', async () => {
  const context = fixture()
  const pending = await pendingPhoto(context)
  const auditCount = (await context.repository.listAudit()).length
  context.repository.failNextAudit = true
  await assert.rejects(context.service.rejectPhoto(pending.id, 'admin-a', 'reject-audit-fails'))
  assert.equal((await context.repository.getPhoto(pending.id)).status, 'pending')
  assert.equal((await context.repository.listAudit()).length, auditCount)
})

test('tokens expire, cannot be reused after finalize, and cannot authorize another submission', async () => {
  const context = fixture()
  const first = await context.service.createFanDraft({ expectedPhotoCount: 1 })
  const second = await context.service.createFanDraft({ expectedPhotoCount: 1 })
  await assert.rejects(
    context.service.uploadPhoto({
      submissionId: second.submission.id, uploadToken: first.uploadToken,
      idempotencyKey: 'wrong-submission', metadata: metadata(), image: image(),
    }),
    (error) => error.code === 'UPLOAD_TOKEN_INVALID',
  )
  const uploaded = await context.service.uploadPhoto({
    submissionId: first.submission.id, uploadToken: first.uploadToken,
    idempotencyKey: 'valid', metadata: metadata(), image: image(),
  })
  await context.service.finalizeFanSubmission(first.submission.id, first.uploadToken)
  await assert.rejects(
    context.service.uploadPhoto({
      submissionId: first.submission.id, uploadToken: first.uploadToken,
      idempotencyKey: 'reuse-after-finalize', metadata: metadata(), image: image(),
    }),
    (error) => ['SUBMISSION_NOT_UPLOADABLE', 'UPLOAD_TOKEN_INVALID'].includes(error.code),
  )
  assert.ok(uploaded)

  context.clock.advance(16 * 60 * 1000)
  await assert.rejects(
    context.service.uploadPhoto({
      submissionId: second.submission.id, uploadToken: second.uploadToken,
      idempotencyKey: 'expired', metadata: metadata(), image: image(),
    }),
    (error) => error.code === 'UPLOAD_TOKEN_INVALID',
  )
})

test('approval is idempotent and derivatives are unmistakably fake in local storage', async () => {
  const context = fixture()
  const pending = await pendingPhoto(context)
  const approved = await context.service.approvePhoto(pending.id, 'admin-a', 'approve-once')
  const repeated = await context.service.approvePhoto(pending.id, 'admin-a', 'approve-once')
  assert.equal(repeated.id, approved.id)
  assert.equal(repeated.activeVersion, 1)
  const bytes = await context.objects.get(approved.activeDisplayObjectKey)
  assert.match(new TextDecoder().decode(bytes), /^FAKE_GALLERY_DERIVATIVE_NOT_SAFELY_PROCESSED:/)
})

test('approval uses process once with the claimed processing attempt and does not revalidate', async () => {
  const context = fixture()
  const pending = await pendingPhoto(context)
  const validationCalls = context.imageValidator.validationCalls.length
  await context.service.approvePhoto(pending.id, 'admin-a', 'process-contract')
  assert.equal(context.imageValidator.validationCalls.length, validationCalls)
  assert.equal(context.imageProcessor.processCalls.length, 1)
  assert.match(context.imageProcessor.processCalls[0].requestId, /^attempt-/)
  assert.equal(context.imageProcessor.processCalls[0].photographerName, pending.metadata.photographerName)
})

test('processing rejects source metadata that does not match the private original before R2 publication', async () => {
  const cases = [
    ['sha256', '0'.repeat(64)],
    ['detectedMimeType', 'image/png'],
    ['width', 1599],
    ['height', 899],
    ['orientation', 6],
    ['isAnimated', true],
  ]

  for (const [field, value] of cases) {
    const context = fixture()
    const pending = await pendingPhoto(context)
    context.imageProcessor.sourceOverrides = { [field]: value }
    await assert.rejects(
      context.service.approvePhoto(pending.id, 'admin-a', `source-mismatch-${field}`),
      (error) => error.code === 'IMAGE_SOURCE_MISMATCH' && error.retryable === false,
    )
    const failed = await context.repository.getPhoto(pending.id)
    assert.equal(failed.status, 'processing_failed')
    assert.equal(failed.activeVersion, 0)
    assert.equal([...context.objects.objects.keys()].some((key) => key.startsWith('derived/')), false)
  }
})

test('two admins cannot concurrently claim the same photo', async () => {
  const context = fixture()
  const pending = await pendingPhoto(context)
  let release
  context.imageProcessor.processGate = new Promise((resolve) => { release = resolve })
  const first = context.service.approvePhoto(pending.id, 'admin-a', 'concurrent-a')
  while ((await context.repository.getPhoto(pending.id)).status !== 'processing') await Promise.resolve()
  await assert.rejects(
    context.service.approvePhoto(pending.id, 'admin-b', 'concurrent-b'),
    (error) => error.code === 'PROCESSING_CONFLICT',
  )
  release()
  assert.equal((await first).status, 'approved')
})

test('an unprocessed or failed new photo is not public and originals never enter public responses', async () => {
  const context = fixture()
  const pending = await pendingPhoto(context)
  assert.equal(await context.service.getPublicPhoto(pending.id), null)
  context.imageProcessor.failProcess = true
  await assert.rejects(context.service.approvePhoto(pending.id, 'admin-a', 'fail-process'))
  assert.equal(await context.service.getPublicPhoto(pending.id), null)
  const failed = await context.repository.getPhoto(pending.id)
  assert.equal(failed.status, 'processing_failed')
  assert.equal(JSON.stringify(await context.service.getPublicPhoto(pending.id)).includes('original'), false)
})

test('published photographer changes switch only after successful reprocessing', async () => {
  const context = fixture()
  const approved = await approvedPhoto(context)
  const oldKey = approved.activeDisplayObjectKey
  context.imageProcessor.failProcess = true
  await assert.rejects(
    context.service.updatePhotoMetadata(approved.id, 'admin-a', 'rename-fail', metadata('新攝影者')),
    (error) => error.code === 'IMAGE_PROCESSING_FAILED',
  )
  const failed = await context.repository.getPhoto(approved.id)
  assert.equal(failed.activeDisplayObjectKey, oldKey)
  assert.equal(failed.metadata.photographerName, '測試攝影者')
  assert.equal((await context.service.getPublicPhoto(approved.id)).photographerName, '測試攝影者')

  context.imageProcessor.failProcess = false
  const retried = await context.service.retryProcessing(approved.id, 'admin-a', 'rename-retry')
  assert.equal(retried.activeVersion, 2)
  assert.equal(retried.metadata.photographerName, '新攝影者')
  assert.notEqual(retried.activeDisplayObjectKey, oldKey)
})

test('approved completion exception without committed evidence preserves derivatives and remains outcome unknown', async () => {
  const context = fixture()
  const pending = await pendingPhoto(context)
  context.repository.failPhotoUpdateOnCall = context.repository.photoUpdateCalls + 2
  await assert.rejects(
    context.service.approvePhoto(pending.id, 'admin-a', 'd1-after-r2'),
    (error) => error.code === 'PUBLISH_OUTCOME_UNKNOWN' && error.retryable === false,
  )
  const unresolved = await context.repository.getPhoto(pending.id)
  assert.equal(context.repository.photoUpdateCalls, 2)
  assert.equal(unresolved.status, 'processing')
  assert.equal(unresolved.activeVersion, 0)
  assert.equal([...context.objects.objects.keys()].filter((key) => key.startsWith('derived/')).length, 2)
  assert.equal(context.objects.deleteCalls.length, 0)
})

test('approved completion commit-then-throw reconciles the exact committed photo without deleting derivatives', async () => {
  const context = fixture()
  const pending = await pendingPhoto(context)
  const originalUpdate = context.repository.updatePhotoIfRevision.bind(context.repository)
  let approvalUpdateCalls = 0
  context.repository.updatePhotoIfRevision = async (...args) => {
    approvalUpdateCalls += 1
    const result = await originalUpdate(...args)
    if (approvalUpdateCalls === 2) throw new Error('ambiguous approved completion after commit')
    return result
  }

  const approved = await context.service.approvePhoto(pending.id, 'admin-a', 'approve-commit-then-throw')
  context.repository.updatePhotoIfRevision = originalUpdate
  assert.equal(approvalUpdateCalls, 2)
  assert.equal(approved.status, 'approved')
  assert.equal(await context.objects.has(approved.activeDisplayObjectKey), true)
  assert.equal(await context.objects.has(approved.activeThumbnailObjectKey), true)
  assert.equal(context.objects.deleteCalls.length, 0)
})

test('approved completion with ambiguous affected-row metadata reconciles exact state without deleting derivatives', async () => {
  const context = fixture()
  const pending = await pendingPhoto(context)
  const originalUpdate = context.repository.updatePhotoIfRevision.bind(context.repository)
  let approvalUpdateCalls = 0
  context.repository.updatePhotoIfRevision = async (...args) => {
    approvalUpdateCalls += 1
    const result = await originalUpdate(...args)
    if (approvalUpdateCalls === 2) {
      throw new Error('D1 affected-row metadata is missing or malformed after commit')
    }
    return result
  }

  const approved = await context.service.approvePhoto(pending.id, 'admin-a', 'approve-ambiguous-meta')
  context.repository.updatePhotoIfRevision = originalUpdate
  assert.equal(approvalUpdateCalls, 2)
  assert.equal(approved.status, 'approved')
  assert.equal(await context.objects.has(approved.activeDisplayObjectKey), true)
  assert.equal(await context.objects.has(approved.activeThumbnailObjectKey), true)
  assert.equal(context.objects.deleteCalls.length, 0)
})

test('approved completion zero-row readback preserves committed derivatives and does not overwrite approved state', async () => {
  const context = fixture()
  const pending = await pendingPhoto(context)
  const originalGet = context.repository.getPhoto.bind(context.repository)
  const originalUpdate = context.repository.updatePhotoIfRevision.bind(context.repository)
  let readCalls = 0
  let approvalUpdateCalls = 0
  context.repository.getPhoto = async (...args) => {
    readCalls += 1
    return readCalls === 3 ? null : originalGet(...args)
  }
  context.repository.updatePhotoIfRevision = async (...args) => {
    approvalUpdateCalls += 1
    const result = await originalUpdate(...args)
    if (approvalUpdateCalls === 2) throw new Error('ambiguous approved completion after commit')
    return result
  }

  await assert.rejects(
    context.service.approvePhoto(pending.id, 'admin-a', 'approve-zero-row'),
    (error) => error.code === 'PUBLISH_OUTCOME_UNKNOWN' && error.retryable === false,
  )
  context.repository.getPhoto = originalGet
  context.repository.updatePhotoIfRevision = originalUpdate
  const committed = await context.repository.getPhoto(pending.id)
  assert.equal(approvalUpdateCalls, 2)
  assert.equal(committed.status, 'approved')
  assert.equal(await context.objects.has(committed.activeDisplayObjectKey), true)
  assert.equal(await context.objects.has(committed.activeThumbnailObjectKey), true)
  assert.equal(context.objects.deleteCalls.length, 0)
})

test('approved completion readback unavailable remains unknown without cleanup or mutation retry', async () => {
  const context = fixture()
  const pending = await pendingPhoto(context)
  const originalGet = context.repository.getPhoto.bind(context.repository)
  const originalUpdate = context.repository.updatePhotoIfRevision.bind(context.repository)
  let readCalls = 0
  let approvalUpdateCalls = 0
  context.repository.getPhoto = async (...args) => {
    readCalls += 1
    if (readCalls === 3) throw new Error('authoritative read unavailable')
    return originalGet(...args)
  }
  context.repository.updatePhotoIfRevision = async (...args) => {
    approvalUpdateCalls += 1
    const result = await originalUpdate(...args)
    if (approvalUpdateCalls === 2) throw new Error('ambiguous approved completion after commit')
    return result
  }

  await assert.rejects(
    context.service.approvePhoto(pending.id, 'admin-a', 'approve-read-unavailable'),
    (error) => error.code === 'PUBLISH_OUTCOME_UNKNOWN' && error.retryable === false,
  )
  context.repository.getPhoto = originalGet
  context.repository.updatePhotoIfRevision = originalUpdate
  const committed = await context.repository.getPhoto(pending.id)
  assert.equal(approvalUpdateCalls, 2)
  assert.equal(committed.status, 'approved')
  assert.equal(await context.objects.has(committed.activeDisplayObjectKey), true)
  assert.equal(await context.objects.has(committed.activeThumbnailObjectKey), true)
  assert.equal(context.objects.deleteCalls.length, 0)
})

test('conflicting approved completion evidence cannot confirm success or authorize derivative cleanup', async () => {
  const context = fixture()
  const pending = await pendingPhoto(context)
  const originalGet = context.repository.getPhoto.bind(context.repository)
  const originalUpdate = context.repository.updatePhotoIfRevision.bind(context.repository)
  let readCalls = 0
  let approvalUpdateCalls = 0
  context.repository.getPhoto = async (...args) => {
    readCalls += 1
    const actual = await originalGet(...args)
    return readCalls === 3 ? { ...actual, activeDisplayObjectKey: 'derived/conflicting/display.webp' } : actual
  }
  context.repository.updatePhotoIfRevision = async (...args) => {
    approvalUpdateCalls += 1
    const result = await originalUpdate(...args)
    if (approvalUpdateCalls === 2) throw new Error('ambiguous approved completion after commit')
    return result
  }

  await assert.rejects(
    context.service.approvePhoto(pending.id, 'admin-a', 'approve-conflicting-readback'),
    (error) => error.code === 'PUBLISH_OUTCOME_UNKNOWN' && error.retryable === false,
  )
  context.repository.getPhoto = originalGet
  context.repository.updatePhotoIfRevision = originalUpdate
  const committed = await context.repository.getPhoto(pending.id)
  assert.equal(approvalUpdateCalls, 2)
  assert.equal(committed.status, 'approved')
  assert.notEqual(committed.activeDisplayObjectKey, 'derived/conflicting/display.webp')
  assert.equal(await context.objects.has(committed.activeDisplayObjectKey), true)
  assert.equal(await context.objects.has(committed.activeThumbnailObjectKey), true)
  assert.equal(context.objects.deleteCalls.length, 0)
})

test('display put failure remains a confirmed pre-completion failure and never publishes a version', async () => {
  const context = fixture()
  const pending = await pendingPhoto(context)
  context.objects.failPutOnCall = context.objects.putCalls.length + 1

  await assert.rejects(
    context.service.approvePhoto(pending.id, 'admin-a', 'display-put-fails'),
    (error) => error.code === 'IMAGE_PROCESSING_FAILED',
  )
  const failed = await context.repository.getPhoto(pending.id)
  assert.equal(failed.status, 'processing_failed')
  assert.equal(failed.activeVersion, 0)
  assert.equal([...context.objects.objects.keys()].some((key) => key.startsWith('derived/')), false)
})

test('a thumbnail put failure precisely removes the completed display and never publishes the version', async () => {
  const context = fixture()
  const pending = await pendingPhoto(context)
  context.objects.failPutOnCall = context.objects.putCalls.length + 2

  await assert.rejects(
    context.service.approvePhoto(pending.id, 'admin-a', 'thumbnail-put-fails'),
    (error) => error.code === 'IMAGE_PROCESSING_FAILED',
  )

  const failed = await context.repository.getPhoto(pending.id)
  const attemptedDisplay = context.objects.putCalls.at(-2).key
  const attemptedThumbnail = context.objects.putCalls.at(-1).key
  assert.match(attemptedDisplay, /\/display\.webp$/)
  assert.match(attemptedThumbnail, /\/thumbnail\.webp$/)
  assert.equal(failed.status, 'processing_failed')
  assert.equal(failed.activeVersion, 0)
  assert.equal(failed.activeDisplayObjectKey, null)
  assert.equal(failed.activeThumbnailObjectKey, null)
  assert.equal(await context.objects.has(attemptedDisplay), false)
  assert.deepEqual(context.objects.deleteCalls, [attemptedDisplay, attemptedThumbnail])
})

test('a publish CAS conflict cleans only its attempt derivatives and preserves old active objects', async () => {
  const context = fixture()
  const approved = await approvedPhoto(context)
  const oldDisplay = approved.activeDisplayObjectKey
  const oldThumbnail = approved.activeThumbnailObjectKey
  context.repository.conflictPhotoUpdateOnCall = context.repository.photoUpdateCalls + 3

  await assert.rejects(
    context.service.updatePhotoMetadata(approved.id, 'admin-a', 'rename-cas-conflict', metadata('New Photographer')),
    (error) => error.code === 'PUBLISH_CONFLICT',
  )

  const failed = await context.repository.getPhoto(approved.id)
  assert.equal(failed.status, 'processing_failed')
  assert.equal(failed.activeVersion, approved.activeVersion)
  assert.equal(failed.activeDisplayObjectKey, oldDisplay)
  assert.equal(failed.activeThumbnailObjectKey, oldThumbnail)
  assert.equal(await context.objects.has(oldDisplay), true)
  assert.equal(await context.objects.has(oldThumbnail), true)
  assert.equal(context.objects.deleteCalls.includes(oldDisplay), false)
  assert.equal(context.objects.deleteCalls.includes(oldThumbnail), false)
  const newKeys = context.objects.putCalls.slice(-2).map((call) => call.key)
  assert.deepEqual(new Set(context.objects.deleteCalls), new Set(newKeys))
  assert.equal(newKeys.every((key) => !context.objects.objects.has(key)), true)
})

test('failed published-photo reprocessing retains the complete old public version and photographer', async () => {
  const context = fixture()
  const approved = await approvedPhoto(context)
  const oldDisplay = approved.activeDisplayObjectKey
  const oldThumbnail = approved.activeThumbnailObjectKey
  context.imageProcessor.failProcess = true

  await assert.rejects(
    context.service.updatePhotoMetadata(approved.id, 'admin-a', 'rename-process-fails', metadata('New Photographer')),
    (error) => error.code === 'IMAGE_PROCESSING_FAILED',
  )

  const failed = await context.repository.getPhoto(approved.id)
  assert.equal(failed.activeVersion, approved.activeVersion)
  assert.equal(failed.activeDisplayObjectKey, oldDisplay)
  assert.equal(failed.activeThumbnailObjectKey, oldThumbnail)
  assert.equal(failed.metadata.photographerName, approved.metadata.photographerName)
  assert.equal(await context.objects.has(oldDisplay), true)
  assert.equal(await context.objects.has(oldThumbnail), true)
})

test('derivative cleanup failure leaves an untracked orphan but cannot publish or delete another version', async () => {
  const context = fixture()
  const pending = await pendingPhoto(context)
  context.objects.failPutOnCall = context.objects.putCalls.length + 2
  context.objects.failDeleteOnCall = context.objects.deleteCalls.length + 1

  await assert.rejects(
    context.service.approvePhoto(pending.id, 'admin-a', 'cleanup-fails'),
    (error) => error.code === 'IMAGE_PROCESSING_FAILED',
  )

  const failed = await context.repository.getPhoto(pending.id)
  const orphanKey = context.objects.putCalls.at(-2).key
  assert.equal(failed.status, 'processing_failed')
  assert.equal(failed.activeVersion, 0)
  assert.equal(failed.activeDisplayObjectKey, null)
  assert.equal(await context.objects.has(orphanKey), true)
  assert.equal(context.objects.deleteCalls[0], orphanKey)
  assert.equal(context.objects.deleteCalls.every((key) => key.includes(`/${failed.processingVersion}/`) || key.includes(`/v${failed.processingVersion}/`)), true)
})

test('an ambiguous D1 insert result preserves the committed original after idempotency verification', async () => {
  const context = fixture()
  const draft = await context.service.createFanDraft({ expectedPhotoCount: 1 })
  context.repository.throwAfterNextInsertCommit = true
  const uploaded = await context.service.uploadPhoto({
    submissionId: draft.submission.id,
    uploadToken: draft.uploadToken,
    idempotencyKey: 'ambiguous-insert',
    metadata: metadata(),
    image: image(),
  })
  assert.equal(await context.objects.has(uploaded.originalObjectKey), true)
  assert.equal(context.objects.deleteCalls.includes(uploaded.originalObjectKey), false)
  assert.equal((await context.repository.listPhotosBySubmission(draft.submission.id)).length, 1)
})

test('upload CAS conflict preserves its exact R2 object and does not retry the D1 mutation', async () => {
  const context = fixture()
  const draft = await context.service.createFanDraft({ expectedPhotoCount: 1 })
  const originalInsert = context.repository.insertPhotoAndIncrement.bind(context.repository)
  let insertCalls = 0
  context.repository.insertPhotoAndIncrement = async (...args) => {
    insertCalls += 1
    const current = await context.repository.getSubmission(draft.submission.id)
    return { applied: false, current }
  }

  await assert.rejects(
    context.service.uploadPhoto({
      submissionId: draft.submission.id,
      uploadToken: draft.uploadToken,
      idempotencyKey: 'cas-conflict-upload',
      metadata: metadata(),
      image: image(),
    }),
    (error) => error.code === 'SUBMISSION_CONFLICT',
  )
  context.repository.insertPhotoAndIncrement = originalInsert
  assert.equal(insertCalls, 1)
  assert.equal(context.objects.putCalls.length, 1)
  assert.equal(context.objects.deleteCalls.length, 0)
  assert.equal(context.objects.objects.size, 1)
})

test('concurrent duplicate returns the first result without deleting either exact object', async () => {
  const context = fixture()
  const draft = await context.service.createFanDraft({ expectedPhotoCount: 2 })
  const winner = await context.service.uploadPhoto({
    submissionId: draft.submission.id,
    uploadToken: draft.uploadToken,
    idempotencyKey: 'prior-winner-upload',
    metadata: metadata('Winner'),
    image: image(),
  })
  const duplicateMetadata = metadata('Loser')
  const duplicateImage = image(128, 'image/png')
  const uploadRequestHash = await fingerprintGalleryUploadRequest({
    submissionId: draft.submission.id,
    contentSha256: createHash('sha256').update(new Uint8Array(duplicateImage.bytes)).digest('hex'),
    detectedMimeType: 'image/png',
    byteSize: 128,
    width: 1600,
    height: 900,
    orientation: 1,
    metadata: duplicateMetadata,
  })
  const duplicateWinner = {
    ...winner,
    uploadIdempotencyKey: 'concurrent-upload',
    uploadRequestHash,
    metadata: duplicateMetadata,
    originalSha256: createHash('sha256').update(new Uint8Array(duplicateImage.bytes)).digest('hex'),
    originalMimeType: 'image/png',
    originalBytes: 128,
    width: 1600,
    height: 900,
    originalOrientation: 1,
  }
  const originalFind = context.repository.findUploadedPhoto.bind(context.repository)
  const originalInsert = context.repository.insertPhotoAndIncrement.bind(context.repository)
  let findCalls = 0
  let insertCalls = 0
  context.repository.findUploadedPhoto = async (submissionId, key) => {
    if (key !== 'concurrent-upload') return originalFind(submissionId, key)
    findCalls += 1
    return findCalls === 1 ? null : duplicateWinner
  }
  context.repository.insertPhotoAndIncrement = async (...args) => {
    insertCalls += 1
    return { applied: false, current: await context.repository.getSubmission(draft.submission.id) }
  }

  const replay = await context.service.uploadPhoto({
    submissionId: draft.submission.id,
    uploadToken: draft.uploadToken,
    idempotencyKey: 'concurrent-upload',
    metadata: duplicateMetadata,
    image: duplicateImage,
  })
  context.repository.findUploadedPhoto = originalFind
  context.repository.insertPhotoAndIncrement = originalInsert
  assert.equal(replay.id, winner.id)
  assert.equal(insertCalls, 1)
  assert.equal(context.objects.putCalls.length, 2)
  assert.equal(context.objects.deleteCalls.length, 0)
})

test('authoritative upload replay fails closed when persisted business fields cannot prove the stored hash', async () => {
  const cases = [
    ['file digest differs', (photo) => ({ ...photo, originalSha256: 'f'.repeat(64) })],
    ['metadata differs', (photo) => ({ ...photo, metadata: { ...photo.metadata, photographerName: 'Different' } })],
    ['dimensions differ', (photo) => ({ ...photo, width: photo.width + 1 })],
    ['required field is missing', (photo) => { const copy = { ...photo }; delete copy.originalSha256; return copy }],
    ['historical fingerprint is null', (photo) => ({ ...photo, uploadRequestHash: null })],
  ]

  for (const [label, alter] of cases) {
    const context = fixture()
    const draft = await context.service.createFanDraft({ expectedPhotoCount: 2 })
    const request = {
      submissionId: draft.submission.id,
      uploadToken: draft.uploadToken,
      idempotencyKey: 'authoritative-source',
      metadata: metadata(),
      image: image(),
    }
    const source = await context.service.uploadPhoto(request)
    const authoritative = alter({ ...source, uploadIdempotencyKey: 'authoritative-replay' })
    const originalFind = context.repository.findUploadedPhoto.bind(context.repository)
    const originalInsert = context.repository.insertPhotoAndIncrement.bind(context.repository)
    let findCalls = 0
    context.repository.findUploadedPhoto = async (_submissionId, key) => {
      if (key !== 'authoritative-replay') return originalFind(_submissionId, key)
      findCalls += 1
      return findCalls === 1 ? null : authoritative
    }
    context.repository.insertPhotoAndIncrement = async () => ({
      applied: false,
      current: await context.repository.getSubmission(draft.submission.id),
    })

    await assert.rejects(
      context.service.uploadPhoto({ ...request, idempotencyKey: 'authoritative-replay' }),
      (error) => error.code === 'PHOTO_RECORD_FAILED',
      label,
    )
    context.repository.findUploadedPhoto = originalFind
    context.repository.insertPhotoAndIncrement = originalInsert
  }
})

test('write exception with zero-row reconciliation preserves the orphan and does not retry', async () => {
  const context = fixture()
  const draft = await context.service.createFanDraft({ expectedPhotoCount: 1 })
  const originalInsert = context.repository.insertPhotoAndIncrement.bind(context.repository)
  let insertCalls = 0
  context.repository.insertPhotoAndIncrement = async () => {
    insertCalls += 1
    throw new Error('ambiguous D1 write')
  }

  await assert.rejects(
    context.service.uploadPhoto({
      submissionId: draft.submission.id,
      uploadToken: draft.uploadToken,
      idempotencyKey: 'zero-row-upload',
      metadata: metadata(),
      image: image(),
    }),
    (error) => error.code === 'PHOTO_RECORD_FAILED',
  )
  context.repository.insertPhotoAndIncrement = originalInsert
  assert.equal(insertCalls, 1)
  assert.equal(context.objects.putCalls.length, 1)
  assert.equal(context.objects.deleteCalls.length, 0)
  assert.equal(context.objects.objects.size, 1)
})

test('commit-then-throw with zero-row reconciliation never deletes the D1-referenced original', async () => {
  const context = fixture()
  const draft = await context.service.createFanDraft({ expectedPhotoCount: 1 })
  const originalFind = context.repository.findUploadedPhoto.bind(context.repository)
  const originalInsert = context.repository.insertPhotoAndIncrement.bind(context.repository)
  let findCalls = 0
  let insertCalls = 0
  context.repository.findUploadedPhoto = async (...args) => {
    findCalls += 1
    return findCalls === 1 ? originalFind(...args) : null
  }
  context.repository.insertPhotoAndIncrement = async (...args) => {
    insertCalls += 1
    context.repository.throwAfterNextInsertCommit = true
    return originalInsert(...args)
  }

  await assert.rejects(
    context.service.uploadPhoto({
      submissionId: draft.submission.id,
      uploadToken: draft.uploadToken,
      idempotencyKey: 'committed-zero-row',
      metadata: metadata(),
      image: image(),
    }),
    (error) => error.code === 'PHOTO_RECORD_FAILED',
  )
  context.repository.findUploadedPhoto = originalFind
  context.repository.insertPhotoAndIncrement = originalInsert
  const committed = await context.repository.listPhotosBySubmission(draft.submission.id)
  assert.equal(insertCalls, 1)
  assert.equal(committed.length, 1)
  assert.equal(await context.objects.has(committed[0].originalObjectKey), true)
  assert.equal(context.objects.deleteCalls.length, 0)
})

test('unavailable reconciliation preserves the original and never retries the D1 mutation', async () => {
  const context = fixture()
  const draft = await context.service.createFanDraft({ expectedPhotoCount: 1 })
  const originalFind = context.repository.findUploadedPhoto.bind(context.repository)
  const originalInsert = context.repository.insertPhotoAndIncrement.bind(context.repository)
  let findCalls = 0
  let insertCalls = 0
  context.repository.findUploadedPhoto = async (...args) => {
    findCalls += 1
    if (findCalls === 1) return originalFind(...args)
    throw new Error('D1 read unavailable')
  }
  context.repository.insertPhotoAndIncrement = async () => {
    insertCalls += 1
    throw new Error('ambiguous D1 write')
  }

  await assert.rejects(
    context.service.uploadPhoto({
      submissionId: draft.submission.id,
      uploadToken: draft.uploadToken,
      idempotencyKey: 'read-unavailable-upload',
      metadata: metadata(),
      image: image(),
    }),
    (error) => error.code === 'PHOTO_RECORD_FAILED',
  )
  context.repository.findUploadedPhoto = originalFind
  context.repository.insertPhotoAndIncrement = originalInsert
  assert.equal(insertCalls, 1)
  assert.equal(context.objects.deleteCalls.length, 0)
  assert.equal(context.objects.objects.size, 1)
})

test('conflicting positive reconciliation evidence cannot confirm an ambiguous write', async () => {
  const context = fixture()
  const draft = await context.service.createFanDraft({ expectedPhotoCount: 1 })
  const originalFind = context.repository.findUploadedPhoto.bind(context.repository)
  const originalInsert = context.repository.insertPhotoAndIncrement.bind(context.repository)
  let findCalls = 0
  let insertCalls = 0
  context.repository.findUploadedPhoto = async (...args) => {
    findCalls += 1
    if (findCalls === 1) return originalFind(...args)
    return {
      id: 'photo-conflicting',
      submissionId: draft.submission.id,
      source: 'fan',
      sortOrder: 0,
      status: 'uploading',
      metadata: metadata(),
      pendingPhotographerName: null,
      originalObjectKey: 'originals/conflicting',
      originalSha256: 'b'.repeat(64),
      originalMimeType: 'image/jpeg',
      originalBytes: 64,
      originalOrientation: 1,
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
      createdAt: '2026-10-21T00:00:00.000Z',
      updatedAt: '2026-10-21T00:00:00.000Z',
      width: 1200,
      height: 800,
      revision: 0,
      uploadIdempotencyKey: 'conflicting-evidence-upload',
      processingErrorCode: null,
      lastMutationId: 'mutation-conflicting',
    }
  }
  context.repository.insertPhotoAndIncrement = async () => {
    insertCalls += 1
    throw new Error('ambiguous D1 write')
  }

  await assert.rejects(
    context.service.uploadPhoto({
      submissionId: draft.submission.id,
      uploadToken: draft.uploadToken,
      idempotencyKey: 'conflicting-evidence-upload',
      metadata: metadata(),
      image: image(),
    }),
    (error) => error.code === 'PHOTO_RECORD_FAILED',
  )
  context.repository.findUploadedPhoto = originalFind
  context.repository.insertPhotoAndIncrement = originalInsert
  assert.equal(insertCalls, 1)
  assert.equal(context.objects.deleteCalls.length, 0)
  assert.equal(context.objects.objects.size, 1)
})

test('a stale processing attempt cannot overwrite or clean a recovered newer attempt', async () => {
  const context = fixture()
  const approved = await approvedPhoto(context)
  let releaseOldAttempt
  context.imageProcessor.processGate = new Promise((resolve) => { releaseOldAttempt = resolve })
  const staleAttempt = context.service.updatePhotoMetadata(
    approved.id,
    'admin-a',
    'stale-attempt',
    metadata('Recovered Photographer'),
  )
  while ((await context.repository.getPhoto(approved.id)).status !== 'processing') await Promise.resolve()

  const abandoned = context.repository.photos.get(approved.id)
  const staleAttemptId = abandoned.processingAttemptId
  context.repository.photos.set(approved.id, {
    ...abandoned,
    status: 'processing_failed',
    processingErrorCode: 'STALE_TIMEOUT',
    revision: abandoned.revision + 1,
  })
  context.imageProcessor.processGate = null
  const recovered = await context.service.retryProcessing(approved.id, 'admin-b', 'recovered-attempt')
  const recoveredAttemptId = context.imageProcessor.processCalls.at(-1).requestId
  const recoveredDisplay = recovered.activeDisplayObjectKey
  const recoveredThumbnail = recovered.activeThumbnailObjectKey

  releaseOldAttempt()
  await assert.rejects(staleAttempt, (error) => error.code === 'STALE_PROCESSING_RESULT')

  const final = await context.repository.getPhoto(approved.id)
  assert.equal(final.activeDisplayObjectKey, recoveredDisplay)
  assert.equal(final.activeThumbnailObjectKey, recoveredThumbnail)
  assert.equal(await context.objects.has(recoveredDisplay), true)
  assert.equal(await context.objects.has(recoveredThumbnail), true)
  assert.equal(context.objects.deleteCalls.includes(recoveredDisplay), false)
  assert.equal(context.objects.deleteCalls.includes(recoveredThumbnail), false)
  assert.equal(context.objects.deleteCalls.every((key) => !key.includes(`/${recoveredAttemptId}/`)), true)
  assert.equal(context.objects.deleteCalls.some((key) => key.includes(`/${staleAttemptId}/`)), true)
})

test('deletion records intent before object cleanup and can resume after cleanup failure', async () => {
  const context = fixture()
  const approved = await approvedPhoto(context)
  context.objects.failNextDelete = true
  await assert.rejects(
    context.service.deletePhoto(approved.id, 'admin-a', 'delete-1'),
    (error) => error.code === 'OBJECT_CLEANUP_FAILED' && error.retryable,
  )
  assert.equal((await context.repository.getPhoto(approved.id)).status, 'deleting')
  const deleted = await context.service.deletePhoto(approved.id, 'admin-a', 'delete-1')
  assert.equal(deleted.status, 'deleted')
  assert.equal(await context.objects.has(approved.originalObjectKey), false)
})

test('rejected originals are retained until 30 days and then cleaned', async () => {
  const context = fixture()
  const pending = await pendingPhoto(context)
  const rejected = await context.service.rejectPhoto(pending.id, 'admin-a', 'reject-1')
  assert.equal(rejected.purgeAfter, '2026-01-06T00:00:00.000Z')
  assert.deepEqual(await context.service.cleanupRejected(), { processed: [], failed: [] })
  context.clock.advance(30 * 24 * 60 * 60 * 1000)
  assert.deepEqual((await context.service.cleanupRejected()).processed, [pending.id])
  assert.equal((await context.repository.getPhoto(pending.id)).status, 'deleted')
})

test('expired drafts clean uploaded objects without touching other submissions', async () => {
  const context = fixture()
  const { draft, photo } = await fanDraftAndPhoto(context)
  const other = await context.service.createFanDraft({ expectedPhotoCount: 1 })
  context.clock.advance(24 * 60 * 60 * 1000)
  const result = await context.service.cleanupExpiredDrafts()
  assert.equal(result.processed.includes(draft.submission.id), true)
  assert.equal(result.processed.includes(other.submission.id), true)
  assert.equal((await context.repository.getPhoto(photo.id)).status, 'deleted')
})

test('admin batches can exceed ten but remain one-photo-at-a-time and each file is checked', async () => {
  const context = fixture()
  const draft = await context.service.createAdminDraft({ expectedPhotoCount: 12, adminId: 'admin-a' })
  for (let index = 0; index < 12; index += 1) {
    await context.service.uploadPhoto({
      submissionId: draft.submission.id, adminId: 'admin-a',
      idempotencyKey: `admin-upload-${index}`, metadata: metadata(`攝影 ${index}`), image: image(),
    })
  }
  assert.equal((await context.repository.listPhotosBySubmission(draft.submission.id)).length, 12)
  const first = (await context.repository.listPhotosBySubmission(draft.submission.id))[0]
  assert.equal((await context.service.directPublishAdminPhoto(first.id, 'admin-a', 'direct-1')).status, 'approved')
  await assert.rejects(
    context.service.uploadPhoto({
      submissionId: draft.submission.id, adminId: 'admin-a',
      idempotencyKey: 'admin-too-large', metadata: metadata(), image: image(10 * MiB + 1),
    }),
    (error) => error.code === 'FILE_TOO_LARGE',
  )
})

test('hide removes a published photo from public output and admin operations are audited', async () => {
  const context = fixture()
  const approved = await approvedPhoto(context)
  assert.ok(await context.service.getPublicPhoto(approved.id))
  await context.service.hidePhoto(approved.id, 'admin-a', 'hide-1')
  assert.equal(await context.service.getPublicPhoto(approved.id), null)
  const actions = (await context.repository.listAudit()).map((event) => event.action)
  for (const expected of ['photo.approved', 'photo.processing_succeeded', 'photo.hidden']) {
    assert.equal(actions.includes(expected), true)
  }
})

test('hide moves processing_failed to hidden with CAS and no storage or processing side effects', async () => {
  const context = fixture()
  const pending = await pendingPhoto(context)
  context.imageProcessor.sourceOverrides = { sha256: '0'.repeat(64) }
  await assert.rejects(
    context.service.approvePhoto(pending.id, 'admin-a', 'make-processing-failed'),
    (error) => error.code === 'IMAGE_SOURCE_MISMATCH',
  )
  const failed = await context.repository.getPhoto(pending.id)
  assert.equal(failed.status, 'processing_failed')
  const deletesBefore = context.objects.deleteCalls.length
  const processesBefore = context.imageProcessor.processCalls.length

  const hidden = await context.service.hidePhoto(failed.id, 'admin-a', 'hide-processing-failed')
  assert.equal(hidden.status, 'hidden')
  assert.equal(hidden.revision, failed.revision + 1)
  assert.equal((await context.repository.getPhoto(failed.id)).status, 'hidden')
  assert.equal((await context.repository.listAudit()).at(-1).action, 'photo.hidden')
  assert.equal(context.objects.deleteCalls.length, deletesBefore)
  assert.equal(context.imageProcessor.processCalls.length, processesBefore)
  assert.equal(await context.service.getPublicPhoto(failed.id), null)
  assert.deepEqual(await context.service.listSimpleV1PublicPhotos(50), [])

  const conflicted = fixture()
  const conflictedPending = await pendingPhoto(conflicted)
  conflicted.imageProcessor.sourceOverrides = { sha256: '0'.repeat(64) }
  await assert.rejects(
    conflicted.service.approvePhoto(conflictedPending.id, 'admin-a', 'make-conflicted-processing-failed'),
    (error) => error.code === 'IMAGE_SOURCE_MISMATCH',
  )
  const conflictedFailed = await conflicted.repository.getPhoto(conflictedPending.id)
  const conflictDeletes = conflicted.objects.deleteCalls.length
  const conflictProcesses = conflicted.imageProcessor.processCalls.length
  conflicted.repository.conflictPhotoUpdateOnCall = conflicted.repository.photoUpdateCalls + 1
  await assert.rejects(
    conflicted.service.hidePhoto(conflictedFailed.id, 'admin-a', 'hide-processing-failed-conflict'),
    (error) => error.code === 'HIDE_CONFLICT',
  )
  assert.equal((await conflicted.repository.getPhoto(conflictedFailed.id)).status, 'processing_failed')
  assert.equal(conflicted.objects.deleteCalls.length, conflictDeletes)
  assert.equal(conflicted.imageProcessor.processCalls.length, conflictProcesses)
})

test('Simple V1 public list returns only safe metadata and preserves Repository order', async () => {
  const context = fixture()
  const approved = await approvedPhoto(context)
  const second = { ...approved, id: 'photo-second', publishedAt: '2026-01-02T00:00:00.000Z' }
  const first = { ...approved, id: 'photo-first', publishedAt: '2026-01-03T00:00:00.000Z' }
  const originalList = context.repository.listApprovedPublicPhotos.bind(context.repository)
  let listCalls = 0
  context.repository.listApprovedPublicPhotos = async (limit) => {
    listCalls += 1
    assert.equal(limit, 10)
    return [first, second]
  }
  const putsBefore = context.objects.putCalls.length
  const deletesBefore = context.objects.deleteCalls.length
  const processesBefore = context.imageProcessor.processCalls.length

  const listed = await context.service.listSimpleV1PublicPhotos(10)

  context.repository.listApprovedPublicPhotos = originalList
  assert.equal(listCalls, 1)
  assert.deepEqual(listed, [
    {
      photoId: 'photo-first', takenDate: approved.metadata.takenDate,
      photographerName: approved.metadata.photographerName, stadium: approved.metadata.stadium,
      description: approved.metadata.description, publishedAt: '2026-01-03T00:00:00.000Z',
      activeVersion: approved.activeVersion,
    },
    {
      photoId: 'photo-second', takenDate: approved.metadata.takenDate,
      photographerName: approved.metadata.photographerName, stadium: approved.metadata.stadium,
      description: approved.metadata.description, publishedAt: '2026-01-02T00:00:00.000Z',
      activeVersion: approved.activeVersion,
    },
  ])
  assert.equal(Object.isFrozen(listed), true)
  assert.equal(listed.every(Object.isFrozen), true)
  const encoded = JSON.stringify(listed)
  for (const secret of ['ObjectKey', 'original', 'reviewerId', 'lastMutationId', 'uploadToken', 'audit', '/gallery-media/']) {
    assert.equal(encoded.includes(secret), false)
  }
  assert.equal(context.objects.putCalls.length, putsBefore)
  assert.equal(context.objects.deleteCalls.length, deletesBefore)
  assert.equal(context.imageProcessor.processCalls.length, processesBefore)
})

test('Simple V1 public list fails closed for every private or malformed row', async () => {
  const context = fixture()
  const approved = await approvedPhoto(context)
  const invalidRows = [
    ...['pending', 'processing', 'processing_failed', 'rejected', 'hidden'].map((status) => ({ ...approved, status })),
    { ...approved, activeVersion: 0 },
    { ...approved, activeVersion: 1.5 },
    { ...approved, activeDisplayObjectKey: null },
    { ...approved, activeThumbnailObjectKey: null },
    { ...approved, publishedAt: '2026-01-01T00:00:00Z' },
    { ...approved, metadata: null },
    { ...approved, metadata: { ...approved.metadata, takenDate: '2026-02-30' } },
    { ...approved, metadata: { ...approved.metadata, photographerName: ' ' } },
    null,
  ]
  const hostile = Object.create(null)
  Object.defineProperty(hostile, 'status', { get() { throw new Error('hostile row') } })
  context.repository.listApprovedPublicPhotos = async () => [...invalidRows, hostile]

  assert.deepEqual(await context.service.listSimpleV1PublicPhotos(50), [])
})

test('Simple V1 public list delegates limit validation and never retries or falls back', async () => {
  const context = fixture()
  for (const limit of [1, 50]) assert.deepEqual(await context.service.listSimpleV1PublicPhotos(limit), [])
  for (const limit of [0, -1, 1.5, Number.NaN, 51]) {
    await assert.rejects(context.service.listSimpleV1PublicPhotos(limit), RangeError)
  }

  let calls = 0
  context.repository.listApprovedPublicPhotos = async () => {
    calls += 1
    throw new Error('private D1 list failure')
  }
  await assert.rejects(context.service.listSimpleV1PublicPhotos(10), /private D1 list failure/u)
  assert.equal(calls, 1)
})

const PUBLIC_MEDIA_PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const PUBLIC_MEDIA_ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174002'

function webpBytes(size = 12) {
  const bytes = new Uint8Array(size)
  bytes.set([0x52, 0x49, 0x46, 0x46], 0)
  bytes.set([0x57, 0x45, 0x42, 0x50], 8)
  return bytes.buffer
}

async function publicMediaFixture() {
  const context = fixture()
  const approved = await approvedPhoto(context)
  const displayKey = `derived/${PUBLIC_MEDIA_PHOTO_ID}/v1/${PUBLIC_MEDIA_ATTEMPT_ID}/display.webp`
  const thumbnailKey = `derived/${PUBLIC_MEDIA_PHOTO_ID}/v1/${PUBLIC_MEDIA_ATTEMPT_ID}/thumbnail.webp`
  const photo = {
    ...approved,
    id: PUBLIC_MEDIA_PHOTO_ID,
    activeVersion: 1,
    activeDisplayObjectKey: displayKey,
    activeThumbnailObjectKey: thumbnailKey,
  }
  context.repository.photos.set(photo.id, structuredClone(photo))
  context.objects.objects.set(displayKey, webpBytes())
  context.objects.objects.set(thumbnailKey, webpBytes())
  return { ...context, photo, displayKey, thumbnailKey }
}

test('Simple V1 public media returns only the current approved display or thumbnail with two authoritative reads', async () => {
  const context = await publicMediaFixture()
  const originalGetPhoto = context.repository.getPhoto.bind(context.repository)
  const originalGetObject = context.objects.get.bind(context.objects)
  const photoReads = []
  const objectReads = []
  context.repository.getPhoto = async (id) => { photoReads.push(id); return originalGetPhoto(id) }
  context.objects.get = async (key) => { objectReads.push(key); return originalGetObject(key) }
  const putsBefore = context.objects.putCalls.length
  const deletesBefore = context.objects.deleteCalls.length
  const processesBefore = context.imageProcessor.processCalls.length

  assert.deepEqual(new Uint8Array(await context.service.getSimpleV1PublicPhotoMedia(
    PUBLIC_MEDIA_PHOTO_ID, 1, 'display')),
  new Uint8Array(webpBytes()))
  assert.deepEqual(new Uint8Array(await context.service.getSimpleV1PublicPhotoMedia(
    PUBLIC_MEDIA_PHOTO_ID, 1, 'thumbnail')),
  new Uint8Array(webpBytes()))
  assert.deepEqual(photoReads, [PUBLIC_MEDIA_PHOTO_ID, PUBLIC_MEDIA_PHOTO_ID,
    PUBLIC_MEDIA_PHOTO_ID, PUBLIC_MEDIA_PHOTO_ID])
  assert.deepEqual(objectReads, [context.displayKey, context.thumbnailKey])
  assert.equal(context.objects.putCalls.length, putsBefore)
  assert.equal(context.objects.deleteCalls.length, deletesBefore)
  assert.equal(context.imageProcessor.processCalls.length, processesBefore)
})

test('Simple V1 public media rejects invalid identity, version, variant, state, and stale version before R2', async () => {
  const context = await publicMediaFixture()
  let objectReads = 0
  const originalGetObject = context.objects.get.bind(context.objects)
  context.objects.get = async (key) => { objectReads += 1; return originalGetObject(key) }
  for (const [photoId, version, variant] of [
    ['photo-invalid', 1, 'display'], [PUBLIC_MEDIA_PHOTO_ID, 0, 'display'],
    [PUBLIC_MEDIA_PHOTO_ID, 1.5, 'display'], [PUBLIC_MEDIA_PHOTO_ID, 2, 'display'],
    [PUBLIC_MEDIA_PHOTO_ID, 1, 'original'],
  ]) assert.equal(await context.service.getSimpleV1PublicPhotoMedia(photoId, version, variant), null)
  assert.equal(await context.service.getSimpleV1PublicPhotoMedia(
    'photo_223e4567-e89b-42d3-a456-426614174001', 1, 'display'), null)
  for (const status of ['pending', 'processing', 'processing_failed', 'rejected', 'hidden']) {
    context.repository.photos.set(PUBLIC_MEDIA_PHOTO_ID, { ...context.photo, status })
    assert.equal(await context.service.getSimpleV1PublicPhotoMedia(PUBLIC_MEDIA_PHOTO_ID, 1, 'display'), null)
  }
  assert.equal(objectReads, 0)
})

test('Simple V1 public media rejects missing and non-canonical derivative identities without fallback', async () => {
  const context = await publicMediaFixture()
  const invalidKeys = [
    null,
    `originals/submission/${PUBLIC_MEDIA_PHOTO_ID}/object`,
    `admin-preview/${PUBLIC_MEDIA_PHOTO_ID}/v1/${PUBLIC_MEDIA_ATTEMPT_ID}/preview.webp`,
    `derived/photo_223e4567-e89b-42d3-a456-426614174001/v1/${PUBLIC_MEDIA_ATTEMPT_ID}/display.webp`,
    `derived/${PUBLIC_MEDIA_PHOTO_ID}/v2/${PUBLIC_MEDIA_ATTEMPT_ID}/display.webp`,
    `derived/${PUBLIC_MEDIA_PHOTO_ID}/v1/${PUBLIC_MEDIA_ATTEMPT_ID}/thumbnail.webp`,
    `derived/${PUBLIC_MEDIA_PHOTO_ID}/v1/attempt_invalid/display.webp`,
    `derived/${PUBLIC_MEDIA_PHOTO_ID}/v1/${PUBLIC_MEDIA_ATTEMPT_ID}/../display.webp`,
    `derived/${PUBLIC_MEDIA_PHOTO_ID}/v1/${PUBLIC_MEDIA_ATTEMPT_ID}/display.webp\u0000`,
  ]
  let objectReads = 0
  context.objects.get = async () => { objectReads += 1; throw new Error('must not read') }
  for (const key of invalidKeys) {
    context.repository.photos.set(PUBLIC_MEDIA_PHOTO_ID, { ...context.photo, activeDisplayObjectKey: key })
    assert.equal(await context.service.getSimpleV1PublicPhotoMedia(PUBLIC_MEDIA_PHOTO_ID, 1, 'display'), null)
  }
  assert.equal(objectReads, 0)
})

test('Simple V1 public media fails closed for missing, malformed, and oversized R2 objects', async () => {
  const context = await publicMediaFixture()
  context.objects.objects.delete(context.displayKey)
  assert.equal(await context.service.getSimpleV1PublicPhotoMedia(PUBLIC_MEDIA_PHOTO_ID, 1, 'display'), null)
  context.objects.objects.set(context.displayKey, new Uint8Array(12).buffer)
  assert.equal(await context.service.getSimpleV1PublicPhotoMedia(PUBLIC_MEDIA_PHOTO_ID, 1, 'display'), null)
  context.objects.objects.set(context.thumbnailKey, webpBytes(4 * MiB + 1))
  assert.equal(await context.service.getSimpleV1PublicPhotoMedia(PUBLIC_MEDIA_PHOTO_ID, 1, 'thumbnail'), null)
})

test('Simple V1 public media revalidates state and exact key after the single R2 read', async () => {
  for (const change of [
    (photo) => ({ ...photo, status: 'hidden' }),
    (photo) => ({ ...photo, activeVersion: 2 }),
    (photo) => ({ ...photo, activeDisplayObjectKey: `derived/${PUBLIC_MEDIA_PHOTO_ID}/v1/${PUBLIC_MEDIA_ATTEMPT_ID.replace(/2$/u, '3')}/display.webp` }),
  ]) {
    const context = await publicMediaFixture()
    const originalGetPhoto = context.repository.getPhoto.bind(context.repository)
    let reads = 0
    let objectReads = 0
    context.repository.getPhoto = async (id) => {
      reads += 1
      const photo = await originalGetPhoto(id)
      return reads === 2 && photo ? change(photo) : photo
    }
    const originalGetObject = context.objects.get.bind(context.objects)
    context.objects.get = async (key) => { objectReads += 1; return originalGetObject(key) }
    assert.equal(await context.service.getSimpleV1PublicPhotoMedia(PUBLIC_MEDIA_PHOTO_ID, 1, 'display'), null)
    assert.equal(reads, 2)
    assert.equal(objectReads, 1)
  }
})

test('Simple V1 public media propagates D1 and R2 exceptions exactly once', async () => {
  const context = await publicMediaFixture()
  let photoReads = 0
  context.repository.getPhoto = async () => { photoReads += 1; throw new Error('D1 unavailable') }
  await assert.rejects(context.service.getSimpleV1PublicPhotoMedia(PUBLIC_MEDIA_PHOTO_ID, 1, 'display'), /D1 unavailable/u)
  assert.equal(photoReads, 1)

  const r2Context = await publicMediaFixture()
  let objectReads = 0
  r2Context.objects.get = async () => { objectReads += 1; throw new Error('R2 unavailable') }
  await assert.rejects(r2Context.service.getSimpleV1PublicPhotoMedia(PUBLIC_MEDIA_PHOTO_ID, 1, 'display'), /R2 unavailable/u)
  assert.equal(objectReads, 1)
})
