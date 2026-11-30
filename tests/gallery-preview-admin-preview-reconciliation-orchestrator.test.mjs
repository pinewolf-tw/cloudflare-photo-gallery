import assert from 'node:assert/strict'
import test from 'node:test'

import {
  GalleryAdminPreviewRepositoryError,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewRepository.ts'
import * as reconciliation from '../gallery-preview/functions/_lib/galleryAdminPreviewReconciliation.ts'
import {
  TrustedGalleryAdminPreviewReconciliationOrchestrator,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewReconciliationOrchestrator.ts'

const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174002'
const OTHER_ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174003'
const CREATED_AT = '2026-10-24T00:00:00.000Z'
const CLAIMED_AT = '2026-10-24T00:01:00.000Z'
const COMPLETED_AT = '2026-10-24T00:02:00.000Z'
const RETIRED_AT = '2026-10-24T00:03:00.000Z'
const SOURCE_SHA256 = 'c'.repeat(64)

function objectKey(attemptId = ATTEMPT_ID) {
  return `admin-preview/${PHOTO_ID}/v2/${attemptId}/preview.webp`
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

function state(status) {
  if (status === 'PENDING') {
    return { revision: 0, preview: preview('PENDING'), history: null }
  }
  if (status === 'PROCESSING') {
    return { revision: 1, preview: preview('PROCESSING'), history: history('PROCESSING') }
  }
  if (status === 'READY') {
    return {
      revision: 2,
      preview: preview('READY', {
        sourceSha256: SOURCE_SHA256,
        mimeType: 'image/webp',
        byteLength: 1024,
        width: 480,
        height: 320,
        updatedAt: COMPLETED_AT,
        completedAt: COMPLETED_AT,
      }),
      history: history('READY', {
        sourceSha256: SOURCE_SHA256,
        putOutcome: 'STORED',
        completedAt: COMPLETED_AT,
      }),
    }
  }
  if (status === 'FAILED') {
    return {
      revision: 2,
      preview: preview('FAILED', { errorCode: 'WORKER_FAILED', updatedAt: COMPLETED_AT }),
      history: history('FAILED'),
    }
  }
  throw new TypeError('Unknown state.')
}

function retiredReady() {
  const ready = state('READY')
  return {
    revision: 3,
    preview: { ...ready.preview, status: 'RETIRED', updatedAt: RETIRED_AT },
    history: { ...ready.history, attemptStatus: 'RETIRED', updatedAt: RETIRED_AT },
  }
}

function retiredFrom(status) {
  const source = state(status)
  return {
    revision: source.revision + 1,
    preview: { ...source.preview, status: 'RETIRED', updatedAt: RETIRED_AT },
    history: { ...source.history, attemptStatus: 'RETIRED', updatedAt: RETIRED_AT },
  }
}

function initializeCommand() {
  return { photoId: PHOTO_ID, createdAt: CREATED_AT, updatedAt: CREATED_AT }
}

function claimCommand() {
  return {
    photoId: PHOTO_ID,
    expectedCreatedAt: CREATED_AT,
    attemptId: ATTEMPT_ID,
    exactObjectKey: objectKey(),
    claimedSourceSha256: SOURCE_SHA256,
    updatedAt: CLAIMED_AT,
  }
}

function readyCommand() {
  return {
    photoId: PHOTO_ID,
    expectedCreatedAt: CREATED_AT,
    attemptCreatedAt: CLAIMED_AT,
    attemptId: ATTEMPT_ID,
    exactObjectKey: objectKey(),
    sourceSha256: SOURCE_SHA256,
    mimeType: 'image/webp',
    byteLength: 1024,
    width: 480,
    height: 320,
    completedAt: COMPLETED_AT,
    updatedAt: COMPLETED_AT,
  }
}

function failedCommand() {
  return {
    photoId: PHOTO_ID,
    expectedCreatedAt: CREATED_AT,
    attemptCreatedAt: CLAIMED_AT,
    attemptId: ATTEMPT_ID,
    exactObjectKey: objectKey(),
    errorCode: 'WORKER_FAILED',
    updatedAt: COMPLETED_AT,
  }
}

class FakeReader {
  constructor(result) {
    this.result = result
    this.error = null
    this.calls = []
  }

  async getCurrentPreviewState(photoId) {
    this.calls.push(photoId)
    if (this.error !== null) throw this.error
    return this.result
  }
}

class DeferredReader extends FakeReader {
  constructor(result) {
    super(result)
    this.release = null
    this.gate = new Promise((resolve) => { this.release = resolve })
  }

  async getCurrentPreviewState(photoId) {
    this.calls.push(photoId)
    await this.gate
    if (this.error !== null) throw this.error
    return this.result
  }
}

function found(current) {
  return { kind: 'FOUND', photoStatus: 'pending', current }
}

function direct(classifier, command, result) {
  return classifier(command, { kind: 'READ_RESULT', result })
}

test('all five methods read once and return the direct B4C classification unchanged', async () => {
  const cases = [
    ['reconcileInitialize', reconciliation.classifyInitializePending,
      initializeCommand(), state('PENDING')],
    ['reconcileClaim', reconciliation.classifyClaimProcessing,
      claimCommand(), state('PROCESSING')],
    ['reconcileReady', reconciliation.classifyCompleteReady,
      readyCommand(), state('READY')],
    ['reconcileFailed', reconciliation.classifyCompleteFailed,
      failedCommand(), state('FAILED')],
    ['reconcileRetire', reconciliation.classifyRetirePreview,
      { photoId: PHOTO_ID, expected: state('READY'), updatedAt: RETIRED_AT }, retiredReady()],
  ]
  for (const [method, classifier, command, current] of cases) {
    const result = found(current)
    const reader = new FakeReader(result)
    const orchestrator = new TrustedGalleryAdminPreviewReconciliationOrchestrator(reader)
    const actual = await orchestrator[method](command)
    const expected = direct(classifier, command, result)
    assert.strictEqual(actual, expected)
    assert.deepEqual(reader.calls, [PHOTO_ID])
    assert.equal(actual.safeRetry, 'FORBIDDEN')
  }
})

test('READ_UNAVAILABLE repository errors fail closed without a committed decision', async () => {
  const reader = new FakeReader(found(state('PROCESSING')))
  reader.error = new GalleryAdminPreviewRepositoryError('READ_UNAVAILABLE')
  const orchestrator = new TrustedGalleryAdminPreviewReconciliationOrchestrator(reader)
  const result = await orchestrator.reconcileClaim(claimCommand())
  assert.deepEqual(result, { decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN' })
  assert.deepEqual(reader.calls, [PHOTO_ID])
})

test('DATA_INTEGRITY_FAILURE repository errors remain integrity failures', async () => {
  const reader = new FakeReader(found(state('READY')))
  reader.error = new GalleryAdminPreviewRepositoryError('DATA_INTEGRITY_FAILURE')
  const orchestrator = new TrustedGalleryAdminPreviewReconciliationOrchestrator(reader)
  const result = await orchestrator.reconcileReady(readyCommand())
  assert.deepEqual(result, { decision: 'DATA_INTEGRITY_FAILURE', safeRetry: 'FORBIDDEN' })
})

test('unknown read exceptions become unavailable, never absence or committed', async () => {
  const reader = new FakeReader(found(state('READY')))
  reader.error = new Error('unknown reader failure')
  const orchestrator = new TrustedGalleryAdminPreviewReconciliationOrchestrator(reader)
  const result = await orchestrator.reconcileReady(readyCommand())
  assert.deepEqual(result, { decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN' })
  assert.notEqual(result.decision, 'CONFIRMED_COMMITTED')
  assert.notEqual(result.decision, 'CONFIRMED_NOT_COMMITTED')
})

test('absence is passed to B4C and remains ambiguous rather than not committed', async () => {
  const absent = { kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' }
  const reader = new FakeReader(absent)
  const orchestrator = new TrustedGalleryAdminPreviewReconciliationOrchestrator(reader)
  const actual = await orchestrator.reconcileInitialize(initializeCommand())
  assert.strictEqual(actual, direct(reconciliation.classifyInitializePending,
    initializeCommand(), absent))
  assert.deepEqual(actual, { decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN' })
})

test('malformed commands reach B4C exact-key validation and fail closed', async () => {
  const reader = new FakeReader(found(state('PROCESSING')))
  const orchestrator = new TrustedGalleryAdminPreviewReconciliationOrchestrator(reader)
  const malformed = { ...claimCommand(), claimedSourceSha256: 'bad', unexpected: true }
  const result = await orchestrator.reconcileClaim(malformed)
  assert.deepEqual(result, { decision: 'DATA_INTEGRITY_FAILURE', safeRetry: 'FORBIDDEN' })
  assert.deepEqual(reader.calls, [])
})

test('an async command mutation cannot replace the snapshotted claim identity', async () => {
  const reader = new DeferredReader(found(state('PROCESSING')))
  const orchestrator = new TrustedGalleryAdminPreviewReconciliationOrchestrator(reader)
  const command = {
    ...claimCommand(),
    attemptId: OTHER_ATTEMPT_ID,
    exactObjectKey: objectKey(OTHER_ATTEMPT_ID),
  }
  const pending = orchestrator.reconcileClaim(command)
  command.attemptId = ATTEMPT_ID
  command.exactObjectKey = objectKey()
  reader.release()
  const result = await pending
  assert.deepEqual(reader.calls, [PHOTO_ID])
  assert.deepEqual(result, { decision: 'CONFIRMED_NOT_COMMITTED', safeRetry: 'FORBIDDEN' })
})

test('RETIRE deep snapshot cannot be replaced through nested mutation during read', async () => {
  const reader = new DeferredReader(found(retiredFrom('FAILED')))
  const orchestrator = new TrustedGalleryAdminPreviewReconciliationOrchestrator(reader)
  const command = { photoId: PHOTO_ID, expected: state('READY'), updatedAt: RETIRED_AT }
  const pending = orchestrator.reconcileRetire(command)
  const failed = state('FAILED')
  Object.assign(command.expected.preview, failed.preview)
  Object.assign(command.expected.history, failed.history)
  command.expected.revision = failed.revision
  reader.release()
  const result = await pending
  assert.deepEqual(result, { decision: 'CONFIRMED_NOT_COMMITTED', safeRetry: 'FORBIDDEN' })
})

test('accessor and throwing Proxy commands fail closed without reading', async () => {
  const accessorReader = new FakeReader(found(state('PENDING')))
  const accessor = { ...initializeCommand() }
  Object.defineProperty(accessor, 'photoId', {
    enumerable: true,
    get() { return PHOTO_ID },
  })
  const accessorResult = await new TrustedGalleryAdminPreviewReconciliationOrchestrator(
    accessorReader,
  ).reconcileInitialize(accessor)
  assert.deepEqual(accessorResult, {
    decision: 'DATA_INTEGRITY_FAILURE', safeRetry: 'FORBIDDEN',
  })
  assert.deepEqual(accessorReader.calls, [])

  const proxyReader = new FakeReader(found(state('PROCESSING')))
  const proxy = new Proxy({}, {
    getPrototypeOf() { throw new Error('hostile command reflection') },
  })
  const proxyResult = await new TrustedGalleryAdminPreviewReconciliationOrchestrator(
    proxyReader,
  ).reconcileClaim(proxy)
  assert.deepEqual(proxyResult, {
    decision: 'DATA_INTEGRITY_FAILURE', safeRetry: 'FORBIDDEN',
  })
  assert.deepEqual(proxyReader.calls, [])
})

test('a throwing Proxy rejection reason cannot escape the unavailable boundary', async () => {
  const reader = new FakeReader(found(state('PROCESSING')))
  reader.error = new Proxy({}, {
    getPrototypeOf() { throw new Error('hostile error reflection') },
  })
  const result = await new TrustedGalleryAdminPreviewReconciliationOrchestrator(
    reader,
  ).reconcileClaim(claimCommand())
  assert.deepEqual(result, { decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN' })
})

test('a malformed resolved reader result remains a B4C integrity failure', async () => {
  const reader = new FakeReader({ kind: 'FOUND', photoStatus: 'pending', current: {} })
  const result = await new TrustedGalleryAdminPreviewReconciliationOrchestrator(
    reader,
  ).reconcileClaim(claimCommand())
  assert.deepEqual(result, {
    decision: 'DATA_INTEGRITY_FAILURE', safeRetry: 'FORBIDDEN',
  })
})

test('the orchestrator exposes only reconciliation and creates no identity or side effect', () => {
  const reader = new FakeReader(found(state('PENDING')))
  const orchestrator = new TrustedGalleryAdminPreviewReconciliationOrchestrator(reader)
  assert.deepEqual(Object.getOwnPropertyNames(
    TrustedGalleryAdminPreviewReconciliationOrchestrator.prototype,
  ).sort(), [
    'constructor',
    'readEvidence',
    'reconcileClaim',
    'reconcileFailed',
    'reconcileInitialize',
    'reconcileReady',
    'reconcileRetire',
  ])
  assert.equal('mutate' in orchestrator, false)
  assert.equal('retry' in orchestrator, false)
  assert.equal('put' in orchestrator, false)
  assert.equal('delete' in orchestrator, false)
  assert.equal('cleanup' in orchestrator, false)
  assert.equal('attemptId' in orchestrator, false)
  assert.equal('objectKey' in orchestrator, false)
  assert.deepEqual(reader.calls, [])
})
