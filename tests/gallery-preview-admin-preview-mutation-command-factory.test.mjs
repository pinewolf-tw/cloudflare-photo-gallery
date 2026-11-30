import assert from 'node:assert/strict'
import test from 'node:test'

import {
  GalleryAdminPreviewMutationCommandFactoryError,
  TrustedGalleryAdminPreviewMutationCommandFactory,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewMutationCommandFactory.ts'
import {
  GalleryAdminPreviewRepositoryError,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewRepository.ts'
import * as reconciliation from '../gallery-preview/functions/_lib/galleryAdminPreviewReconciliation.ts'

const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174002'
const CREATED_AT = '2026-10-25T00:00:00.000Z'
const CLAIMED_AT = '2026-10-25T00:01:00.000Z'
const COMPLETED_AT = '2026-10-25T00:02:00.000Z'
const SOURCE_SHA256 = 'c'.repeat(64)

function objectKey() {
  return `admin-preview/${PHOTO_ID}/v2/${ATTEMPT_ID}/preview.webp`
}

function preview(status, overrides = {}) {
  return {
    photoId: PHOTO_ID,
    photoStatus: 'pending',
    status,
    version: status === 'PENDING' ? 1 : 2,
    attemptId: status === 'PENDING' ? null : ATTEMPT_ID,
    objectKey: status === 'PENDING' ? null : objectKey(),
    mimeType: null,
    byteLength: null,
    width: null,
    height: null,
    sourceSha256: null,
    claimedSourceSha256: status === 'PENDING' ? null : SOURCE_SHA256,
    errorCode: null,
    createdAt: CREATED_AT,
    updatedAt: status === 'PENDING' ? CREATED_AT : CLAIMED_AT,
    completedAt: null,
    ...overrides,
  }
}

function history(status, overrides = {}) {
  return {
    photoId: PHOTO_ID,
    version: 2,
    attemptId: ATTEMPT_ID,
    exactObjectKey: objectKey(),
    attemptStatus: status,
    sourceSha256: null,
    claimedSourceSha256: SOURCE_SHA256,
    putOutcome: 'UNKNOWN',
    createdAt: CLAIMED_AT,
    updatedAt: status === 'PROCESSING' ? CLAIMED_AT : COMPLETED_AT,
    completedAt: null,
    ...overrides,
  }
}

function current(status) {
  if (status === 'PENDING') return { revision: 0, preview: preview(status), history: null }
  if (status === 'PROCESSING') {
    return { revision: 1, preview: preview(status), history: history(status) }
  }
  if (status === 'FAILED') {
    return {
      revision: 2,
      preview: preview(status, { errorCode: 'PROCESSOR_FAILED', updatedAt: COMPLETED_AT }),
      history: history(status),
    }
  }
  throw new TypeError('Unknown state.')
}

class Reader {
  constructor(state = null) {
    this.state = state
    this.pendingCalls = []
    this.currentCalls = []
  }

  async getPendingPhotoForPreview(photoId) {
    this.pendingCalls.push(photoId)
    return {
      kind: 'FOUND',
      source: {
        photoId: PHOTO_ID,
        photoStatus: 'pending',
        originalObjectKey: `gallery-original/${PHOTO_ID}/original.webp`,
        originalSha256: SOURCE_SHA256,
        originalMimeType: 'image/webp',
      },
      current: this.state,
    }
  }

  async getCurrentPreviewState(photoId) {
    this.currentCalls.push(photoId)
    return { kind: 'FOUND', photoStatus: 'pending', current: this.state }
  }

  async getReadyPreviewForAdmin() {
    throw new Error('not used')
  }
}

function factory(reader, now = CLAIMED_AT, attemptId = ATTEMPT_ID) {
  return new TrustedGalleryAdminPreviewMutationCommandFactory({
    reader,
    now: () => now,
    createAttemptId: () => attemptId,
  })
}

function evidence(state) {
  return { kind: 'READ_RESULT', result: { kind: 'FOUND', photoStatus: 'pending', current: state } }
}

async function rejectsKind(operation, kind) {
  await assert.rejects(operation, (error) => {
    assert.equal(error instanceof GalleryAdminPreviewMutationCommandFactoryError, true)
    assert.equal(error.kind, kind)
    return true
  })
}

test('constructs four immutable B4C-compatible commands from reader evidence', async () => {
  const initialize = await factory(new Reader(null), CREATED_AT).createInitialize(PHOTO_ID)
  assert.deepEqual(reconciliation.classifyInitializePending(
    initialize, evidence(null),
  ), { decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN' })

  const pending = current('PENDING')
  const claim = await factory(new Reader(pending)).createClaim(PHOTO_ID)
  assert.equal(claim.claimedSourceSha256, SOURCE_SHA256)
  assert.equal(claim.attemptId, ATTEMPT_ID)
  assert.equal(claim.exactObjectKey, objectKey())
  assert.deepEqual(reconciliation.classifyClaimProcessing(
    claim, evidence(pending),
  ), { decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN' })

  const processing = current('PROCESSING')
  const failed = await factory(new Reader(processing), COMPLETED_AT)
    .createFailed(PHOTO_ID)
  assert.equal(failed.attemptId, processing.preview.attemptId)
  assert.equal(failed.exactObjectKey, processing.preview.objectKey)
  assert.equal(failed.errorCode, 'PROCESSING_FAILED')
  assert.deepEqual(reconciliation.classifyCompleteFailed(
    failed, evidence(processing),
  ), { decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN' })

  const retired = await factory(new Reader(processing), COMPLETED_AT).createRetire(PHOTO_ID)
  assert.deepEqual(reconciliation.classifyRetirePreview(
    retired, evidence(processing),
  ), { decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN' })
  for (const command of [initialize, claim, failed, retired]) assert.equal(Object.isFrozen(command), true)
})

test('claim identity comes only from reader source and injected generators', async () => {
  const reader = new Reader(current('PENDING'))
  const claim = await factory(reader).createClaim(PHOTO_ID)
  assert.deepEqual(reader.pendingCalls, [PHOTO_ID])
  assert.equal(claim.claimedSourceSha256, SOURCE_SHA256)
  assert.equal(claim.exactObjectKey, objectKey())
  assert.equal('originalObjectKey' in claim, false)
})

test('mutating reader input after construction cannot change a command', async () => {
  const pending = current('PENDING')
  const command = await factory(new Reader(pending)).createClaim(PHOTO_ID)
  pending.preview.createdAt = COMPLETED_AT
  assert.equal(command.expectedCreatedAt, CREATED_AT)
  assert.equal(command.claimedSourceSha256, SOURCE_SHA256)
})

test('RETIRE takes a complete deep snapshot including nullable identity', async () => {
  const processing = current('PROCESSING')
  const command = await factory(new Reader(processing), COMPLETED_AT).createRetire(PHOTO_ID)
  processing.preview.attemptId = null
  processing.history.claimedSourceSha256 = 'd'.repeat(64)
  assert.equal(command.expected.preview.attemptId, ATTEMPT_ID)
  assert.equal(command.expected.history.claimedSourceSha256, SOURCE_SHA256)
  assert.equal(Object.isFrozen(command.expected), true)
  assert.equal(Object.isFrozen(command.expected.preview), true)
  assert.equal(Object.isFrozen(command.expected.history), true)
})

test('accessors, throwing proxies, symbols, extra keys, and prototypes fail closed', async () => {
  const cases = []
  const accessor = current('PENDING')
  Object.defineProperty(accessor.preview, 'createdAt', {
    enumerable: true,
    get() { return CREATED_AT },
  })
  cases.push(accessor)
  cases.push(new Proxy(current('PENDING'), { getPrototypeOf() { throw new Error('trap') } }))
  const symbol = current('PENDING')
  symbol.preview[Symbol('hostile')] = true
  cases.push(symbol)
  cases.push({ ...current('PENDING'), extra: true })
  cases.push(Object.assign(Object.create({ hostile: true }), current('PENDING')))
  for (const hostile of cases) {
    await rejectsKind(() => factory(new Reader(hostile)).createClaim(PHOTO_ID), 'DATA_INTEGRITY_FAILURE')
  }

  const hostileSourceReader = new Reader(current('PENDING'))
  hostileSourceReader.getPendingPhotoForPreview = async () => {
    const result = await Reader.prototype.getPendingPhotoForPreview.call(hostileSourceReader, PHOTO_ID)
    Object.defineProperty(result.source, 'originalSha256', {
      enumerable: true,
      get() { return SOURCE_SHA256 },
    })
    return result
  }
  await rejectsKind(
    () => factory(hostileSourceReader).createClaim(PHOTO_ID),
    'DATA_INTEGRITY_FAILURE',
  )
})

test('only an exact NOT_FOUND result is treated as ineligible', async () => {
  const legitimate = new Reader(null)
  legitimate.getPendingPhotoForPreview = async () => ({ kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' })
  await rejectsKind(() => factory(legitimate).createInitialize(PHOTO_ID), 'NOT_ELIGIBLE')

  const malformed = []
  malformed.push({ kind: 'NOT_FOUND_OR_NOT_ELIGIBLE', extra: true })
  malformed.push(Object.assign(
    { kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' },
    { [Symbol('hostile')]: true },
  ))
  const accessor = {}
  Object.defineProperty(accessor, 'kind', {
    enumerable: true,
    get() { return 'NOT_FOUND_OR_NOT_ELIGIBLE' },
  })
  malformed.push(accessor)
  malformed.push(Object.assign(
    Object.create({ hostile: true }),
    { kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' },
  ))
  malformed.push(new Proxy({ kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' }, {
    getOwnPropertyDescriptor() { throw new Error('reflection trap') },
  }))

  for (const result of malformed) {
    const reader = new Reader(null)
    reader.getPendingPhotoForPreview = async () => result
    await rejectsKind(
      () => factory(reader).createInitialize(PHOTO_ID),
      'DATA_INTEGRITY_FAILURE',
    )
  }
})

test('malformed photo, timestamp, attempt, key source, and failure code are rejected', async () => {
  await rejectsKind(() => factory(new Reader(null)).createInitialize('bad'), 'DATA_INTEGRITY_FAILURE')
  await rejectsKind(
    () => factory(new Reader(null), '2026-10-25T00:00:00Z').createInitialize(PHOTO_ID),
    'DATA_INTEGRITY_FAILURE',
  )
  await rejectsKind(
    () => factory(new Reader(current('PENDING')), CLAIMED_AT, 'attempt_bad').createClaim(PHOTO_ID),
    'DATA_INTEGRITY_FAILURE',
  )
  const reader = new Reader(current('PENDING'))
  reader.getPendingPhotoForPreview = async () => ({
    kind: 'FOUND', source: {
      photoId: PHOTO_ID, photoStatus: 'pending', originalObjectKey: 'key',
      originalSha256: 'd'.repeat(63), originalMimeType: 'image/webp',
    }, current: current('PENDING'),
  })
  await rejectsKind(() => factory(reader).createClaim(PHOTO_ID), 'DATA_INTEGRITY_FAILURE')
  await rejectsKind(
    () => factory(new Reader(current('PROCESSING')), CREATED_AT).createFailed(PHOTO_ID),
    'DATA_INTEGRITY_FAILURE',
  )
  const throwingClock = new Proxy(() => CLAIMED_AT, {
    apply() { throw new Error('clock failed') },
  })
  await rejectsKind(
    () => new TrustedGalleryAdminPreviewMutationCommandFactory({
      reader: new Reader(null), now: throwingClock, createAttemptId: () => ATTEMPT_ID,
    }).createInitialize(PHOTO_ID),
    'DATA_INTEGRITY_FAILURE',
  )
  const throwingGenerator = new Proxy(() => ATTEMPT_ID, {
    apply() { throw new Error('generator failed') },
  })
  await rejectsKind(
    () => new TrustedGalleryAdminPreviewMutationCommandFactory({
      reader: new Reader(current('PENDING')), now: () => CLAIMED_AT,
      createAttemptId: throwingGenerator,
    }).createClaim(PHOTO_ID),
    'DATA_INTEGRITY_FAILURE',
  )
})

test('ineligible states and repository failures remain fail closed', async () => {
  await rejectsKind(
    () => factory(new Reader(current('PENDING'))).createInitialize(PHOTO_ID),
    'NOT_ELIGIBLE',
  )
  await rejectsKind(() => factory(new Reader(null)).createClaim(PHOTO_ID), 'NOT_ELIGIBLE')
  await rejectsKind(
    () => factory(new Reader(current('FAILED'))).createFailed(PHOTO_ID),
    'NOT_ELIGIBLE',
  )
  await rejectsKind(
    () => factory(new Reader({
      revision: 3,
      preview: { ...current('FAILED').preview, status: 'RETIRED' },
      history: { ...current('FAILED').history, attemptStatus: 'RETIRED' },
    })).createRetire(PHOTO_ID),
    'NOT_ELIGIBLE',
  )
  const reader = new Reader(null)
  reader.getPendingPhotoForPreview = async () => { throw new Error('unavailable') }
  await rejectsKind(() => factory(reader).createInitialize(PHOTO_ID), 'READ_UNAVAILABLE')
  reader.getPendingPhotoForPreview = async () => {
    throw new GalleryAdminPreviewRepositoryError('DATA_INTEGRITY_FAILURE')
  }
  await rejectsKind(
    () => factory(reader).createInitialize(PHOTO_ID),
    'DATA_INTEGRITY_FAILURE',
  )
})

test('READY construction and mutation side effects are unavailable', () => {
  const instance = factory(new Reader(null))
  const methods = Object.getOwnPropertyNames(
    TrustedGalleryAdminPreviewMutationCommandFactory.prototype,
  )
  assert.equal(methods.includes('createReady'), false)
  assert.equal('mutate' in instance, false)
  assert.equal('retry' in instance, false)
  assert.equal('put' in instance, false)
  assert.equal('delete' in instance, false)
  assert.equal('cleanup' in instance, false)
})
