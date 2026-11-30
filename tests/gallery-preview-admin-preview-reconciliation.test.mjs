import assert from 'node:assert/strict'
import test from 'node:test'

import * as reconciliation from '../gallery-preview/functions/_lib/galleryAdminPreviewReconciliation.ts'

const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174002'
const OTHER_ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174003'
const CREATED_AT = '2026-10-24T00:00:00.000Z'
const CLAIMED_AT = '2026-10-24T00:01:00.000Z'
const COMPLETED_AT = '2026-10-24T00:02:00.000Z'
const RETIRED_AT = '2026-10-24T00:03:00.000Z'
const SOURCE_SHA256 = 'c'.repeat(64)
const OTHER_SOURCE_SHA256 = 'd'.repeat(64)

function key(attemptId = ATTEMPT_ID) {
  return `admin-preview/${PHOTO_ID}/v2/${attemptId}/preview.webp`
}

function preview(status, overrides = {}) {
  return {
    photoId: PHOTO_ID,
    photoStatus: 'pending',
    status,
    version: status === 'PENDING' ? 1 : 2,
    attemptId: status === 'PENDING' ? null : ATTEMPT_ID,
    objectKey: status === 'PENDING' ? null : key(),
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
    exactObjectKey: key(),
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
        sourceSha256: SOURCE_SHA256, mimeType: 'image/webp', byteLength: 1024,
        width: 480, height: 320, updatedAt: COMPLETED_AT, completedAt: COMPLETED_AT,
      }),
      history: history('READY', {
        sourceSha256: SOURCE_SHA256, putOutcome: 'STORED', completedAt: COMPLETED_AT,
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
  throw new TypeError('Unknown test state.')
}

function retiredFrom(status) {
  if (status === 'PENDING') {
    return {
      revision: 1,
      preview: preview('RETIRED', {
        version: 1, attemptId: null, objectKey: null, updatedAt: CLAIMED_AT,
      }),
      history: null,
    }
  }
  const source = state(status)
  return {
    revision: source.revision + 1,
    preview: { ...source.preview, status: 'RETIRED', updatedAt: RETIRED_AT },
    history: { ...source.history, attemptStatus: 'RETIRED', updatedAt: RETIRED_AT },
  }
}

function found(current, photoStatus = 'pending') {
  const normalized = current === null ? null : {
    ...current,
    preview: { ...current.preview, photoStatus },
  }
  return { kind: 'READ_RESULT', result: { kind: 'FOUND', photoStatus, current: normalized } }
}

function absent() {
  return { kind: 'READ_RESULT', result: { kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' } }
}

function initializeCommand(executorReport = 'NONE') {
  return { photoId: PHOTO_ID, createdAt: CREATED_AT, updatedAt: CREATED_AT, executorReport }
}

function claimCommand(executorReport = 'NONE') {
  return {
    photoId: PHOTO_ID, expectedCreatedAt: CREATED_AT, attemptId: ATTEMPT_ID,
    exactObjectKey: key(), claimedSourceSha256: SOURCE_SHA256,
    updatedAt: CLAIMED_AT, executorReport,
  }
}

function readyCommand(executorReport = 'NONE') {
  return {
    photoId: PHOTO_ID, expectedCreatedAt: CREATED_AT, attemptCreatedAt: CLAIMED_AT,
    attemptId: ATTEMPT_ID, exactObjectKey: key(), sourceSha256: SOURCE_SHA256,
    mimeType: 'image/webp', byteLength: 1024, width: 480, height: 320,
    completedAt: COMPLETED_AT, updatedAt: COMPLETED_AT, executorReport,
  }
}

function failedCommand(executorReport = 'NONE') {
  return {
    photoId: PHOTO_ID, expectedCreatedAt: CREATED_AT, attemptCreatedAt: CLAIMED_AT,
    attemptId: ATTEMPT_ID, exactObjectKey: key(), errorCode: 'WORKER_FAILED',
    updatedAt: COMPLETED_AT, executorReport,
  }
}

function decision(result, expected) {
  assert.deepEqual(result, { decision: expected, safeRetry: 'FORBIDDEN' })
}

test('exact initialize and claim targets are confirmed committed', () => {
  decision(reconciliation.classifyInitializePending(initializeCommand(), found(state('PENDING'))),
    'CONFIRMED_COMMITTED')
  decision(reconciliation.classifyClaimProcessing(claimCommand(), found(state('PROCESSING'))),
    'CONFIRMED_COMMITTED')
})

test('general reads of absence or previous state stay ambiguous', () => {
  decision(reconciliation.classifyInitializePending(initializeCommand(), absent()), 'STILL_AMBIGUOUS')
  decision(reconciliation.classifyInitializePending(initializeCommand(), found(null)), 'STILL_AMBIGUOUS')
  decision(reconciliation.classifyClaimProcessing(claimCommand(), found(state('PENDING'))),
    'STILL_AMBIGUOUS')
})

test('reported pre-dispatch and rollback are untrusted and do not authorize retry', () => {
  decision(reconciliation.classifyInitializePending(
    initializeCommand('PRE_DISPATCH_REPORTED'), absent()), 'STILL_AMBIGUOUS')
  decision(reconciliation.classifyClaimProcessing(
    claimCommand('ROLLBACK_REPORTED'), found(state('PENDING'))), 'STILL_AMBIGUOUS')
})

test('commit-then-throw and CAS zero-row rely only on read-back evidence', () => {
  decision(reconciliation.classifyClaimProcessing(
    claimCommand('COMMIT_THEN_THROW_REPORTED'), found(state('PROCESSING'))),
  'CONFIRMED_COMMITTED')
  decision(reconciliation.classifyClaimProcessing(
    claimCommand('CAS_ZERO_ROW_REPORTED'), found(state('PROCESSING'))),
  'CONFIRMED_COMMITTED')
  decision(reconciliation.classifyClaimProcessing(
    claimCommand('CAS_ZERO_ROW_REPORTED'), found(state('PENDING'))), 'STILL_AMBIGUOUS')
})

test('competing claims and different attempt identities never confirm this claim', () => {
  const competing = state('PROCESSING')
  competing.preview = {
    ...competing.preview, attemptId: OTHER_ATTEMPT_ID, objectKey: key(OTHER_ATTEMPT_ID),
  }
  competing.history = {
    ...competing.history, attemptId: OTHER_ATTEMPT_ID, exactObjectKey: key(OTHER_ATTEMPT_ID),
  }
  decision(reconciliation.classifyClaimProcessing(claimCommand(), found(competing)),
    'CONFIRMED_NOT_COMMITTED')
  decision(reconciliation.classifyCompleteReady(readyCommand(), found(competing)),
    'CONFIRMED_NOT_COMMITTED')
})

test('same-attempt READY, FAILED, and RETIRED descendants confirm the claim effect', () => {
  for (const descendant of [state('READY'), state('FAILED'), retiredFrom('PROCESSING'),
    retiredFrom('READY'), retiredFrom('FAILED')]) {
    decision(reconciliation.classifyClaimProcessing(claimCommand(), found(descendant)),
      'CONFIRMED_COMMITTED')
  }
})

test('claim descendants require the exact claimed source identity', () => {
  const differentClaim = { ...claimCommand(), claimedSourceSha256: 'd'.repeat(64) }
  for (const descendant of [state('PROCESSING'), state('READY'), state('FAILED'),
    retiredFrom('PROCESSING'), retiredFrom('READY'), retiredFrom('FAILED')]) {
    decision(reconciliation.classifyClaimProcessing(differentClaim, found(descendant)),
      'CONFIRMED_NOT_COMMITTED')
  }
  const malformed = state('READY')
  delete malformed.preview.claimedSourceSha256
  decision(reconciliation.classifyClaimProcessing(claimCommand(), found(malformed)),
    'DATA_INTEGRITY_FAILURE')
})

test('claim descendants require the exact persisted claim timestamp', () => {
  decision(reconciliation.classifyClaimProcessing(claimCommand(), found(state('READY'))),
    'CONFIRMED_COMMITTED')
  const wrongTimestamp = { ...claimCommand(), updatedAt: '2026-10-24T00:00:30.000Z' }
  for (const descendant of [state('READY'), state('FAILED'), retiredFrom('PROCESSING'),
    retiredFrom('READY'), retiredFrom('FAILED')]) {
    decision(reconciliation.classifyClaimProcessing(wrongTimestamp, found(descendant)),
      'STILL_AMBIGUOUS')
  }
})

test('exact READY confirms database effect but RETIRED-from-READY stays ambiguous', () => {
  decision(reconciliation.classifyCompleteReady(readyCommand(), found(state('READY'))),
    'CONFIRMED_COMMITTED')
  decision(reconciliation.classifyCompleteReady(readyCommand(), found(retiredFrom('READY'))),
    'STILL_AMBIGUOUS')
})

test('exact READY with a different canonical command SHA is not confirmed committed', () => {
  const command = { ...readyCommand(), sourceSha256: OTHER_SOURCE_SHA256 }
  decision(reconciliation.classifyCompleteReady(command, found(state('READY'))),
    'CONFIRMED_NOT_COMMITTED')
})

test('RETIRED-from-READY with a different canonical command SHA is not confirmed committed', () => {
  const command = { ...readyCommand(), sourceSha256: OTHER_SOURCE_SHA256 }
  decision(reconciliation.classifyCompleteReady(command, found(retiredFrom('READY'))),
    'CONFIRMED_NOT_COMMITTED')
})

test('READY metadata mismatch and mutually exclusive FAILED state rule out the command', () => {
  const mismatch = state('READY')
  mismatch.preview = { ...mismatch.preview, byteLength: 2048 }
  decision(reconciliation.classifyCompleteReady(readyCommand(), found(mismatch)),
    'CONFIRMED_NOT_COMMITTED')
  decision(reconciliation.classifyCompleteReady(readyCommand(), found(state('FAILED'))),
    'CONFIRMED_NOT_COMMITTED')
})

test('exact FAILED confirms database effect but RETIRED-from-FAILED stays ambiguous', () => {
  decision(reconciliation.classifyCompleteFailed(failedCommand(), found(state('FAILED'))),
    'CONFIRMED_COMMITTED')
  decision(reconciliation.classifyCompleteFailed(failedCommand(), found(retiredFrom('FAILED'))),
    'STILL_AMBIGUOUS')
})

test('FAILED completion never permits a new claim or automatic retry', () => {
  const result = reconciliation.classifyCompleteFailed(failedCommand(), found(state('PROCESSING')))
  decision(result, 'STILL_AMBIGUOUS')
  assert.equal(result.safeRetry, 'FORBIDDEN')
  decision(reconciliation.classifyClaimProcessing(claimCommand(), found(state('FAILED'))),
    'CONFIRMED_COMMITTED')
})

test('exact retirement matches the specified previous snapshot', () => {
  const expected = state('READY')
  const command = { photoId: PHOTO_ID, expected, updatedAt: RETIRED_AT }
  decision(reconciliation.classifyRetirePreview(command, found(retiredFrom('READY'))),
    'CONFIRMED_COMMITTED')
})

test('retirement cannot be inferred from a mismatched previous snapshot', () => {
  const command = { photoId: PHOTO_ID, expected: state('FAILED'), updatedAt: RETIRED_AT }
  decision(reconciliation.classifyRetirePreview(command, found(retiredFrom('READY'))),
    'CONFIRMED_NOT_COMMITTED')
})

test('unchanged retirement source remains ambiguous without trusted authority', () => {
  const expected = state('READY')
  const command = { photoId: PHOTO_ID, expected, updatedAt: RETIRED_AT,
    executorReport: 'ROLLBACK_REPORTED' }
  decision(reconciliation.classifyRetirePreview(command, found(expected)), 'STILL_AMBIGUOUS')
})

test('read unavailable always stays ambiguous', () => {
  for (const classify of [
    () => reconciliation.classifyInitializePending(initializeCommand(), { kind: 'READ_UNAVAILABLE' }),
    () => reconciliation.classifyClaimProcessing(claimCommand(), { kind: 'READ_UNAVAILABLE' }),
    () => reconciliation.classifyCompleteReady(readyCommand(), { kind: 'READ_UNAVAILABLE' }),
    () => reconciliation.classifyCompleteFailed(failedCommand(), { kind: 'READ_UNAVAILABLE' }),
    () => reconciliation.classifyRetirePreview(
      { photoId: PHOTO_ID, expected: state('READY'), updatedAt: RETIRED_AT },
      { kind: 'READ_UNAVAILABLE' }),
  ]) decision(classify(), 'STILL_AMBIGUOUS')
})

test('malformed Current or History fails closed as data integrity failure', () => {
  const malformedCurrent = state('READY')
  malformedCurrent.revision = 1
  decision(reconciliation.classifyCompleteReady(readyCommand(), found(malformedCurrent)),
    'DATA_INTEGRITY_FAILURE')
  const malformedHistory = state('READY')
  malformedHistory.history = null
  decision(reconciliation.classifyCompleteReady(readyCommand(), found(malformedHistory)),
    'DATA_INTEGRITY_FAILURE')
  decision(reconciliation.classifyClaimProcessing(claimCommand(),
    { kind: 'DATA_INTEGRITY_FAILURE' }), 'DATA_INTEGRITY_FAILURE')
})

test('hostile Proxy reflection failures return data integrity failure instead of escaping', () => {
  const hostile = new Proxy({}, {
    getPrototypeOf() { throw new Error('hostile reflection') },
  })
  decision(reconciliation.classifyClaimProcessing(claimCommand(), hostile),
    'DATA_INTEGRITY_FAILURE')
  decision(reconciliation.classifyClaimProcessing(hostile, found(state('PROCESSING'))),
    'DATA_INTEGRITY_FAILURE')
})

test('accessors, extra keys, symbols, and missing own properties fail closed', () => {
  const accessorEvidence = { kind: 'READ_RESULT' }
  Object.defineProperty(accessorEvidence, 'result', {
    enumerable: true,
    get() { return found(state('PROCESSING')).result },
  })
  decision(reconciliation.classifyClaimProcessing(claimCommand(), accessorEvidence),
    'DATA_INTEGRITY_FAILURE')

  const extraEvidence = { ...found(state('PROCESSING')), unexpected: true }
  decision(reconciliation.classifyClaimProcessing(claimCommand(), extraEvidence),
    'DATA_INTEGRITY_FAILURE')

  const symbolEvidence = found(state('PROCESSING'))
  symbolEvidence[Symbol('unexpected')] = true
  decision(reconciliation.classifyClaimProcessing(claimCommand(), symbolEvidence),
    'DATA_INTEGRITY_FAILURE')

  const missingOwnProperty = Object.create({ result: found(state('PROCESSING')).result })
  missingOwnProperty.kind = 'READ_RESULT'
  decision(reconciliation.classifyClaimProcessing(claimCommand(), missingOwnProperty),
    'DATA_INTEGRITY_FAILURE')
})

test('photo status changes do not erase a committed effect but forbid automatic retry', () => {
  const result = reconciliation.classifyClaimProcessing(
    claimCommand(), found(state('PROCESSING'), 'approved'))
  decision(result, 'CONFIRMED_COMMITTED')
  assert.equal(result.safeRetry, 'FORBIDDEN')
})

test('invalid commands fail closed and classifiers never create identity or timestamps', () => {
  const invalid = { ...claimCommand(), exactObjectKey: key(OTHER_ATTEMPT_ID) }
  decision(reconciliation.classifyClaimProcessing(invalid, found(state('PROCESSING'))),
    'DATA_INTEGRITY_FAILURE')
  const command = Object.freeze(claimCommand())
  const before = structuredClone(command)
  reconciliation.classifyClaimProcessing(command, found(state('PROCESSING')))
  assert.deepEqual(command, before)
})

test('result contract exposes no cleanup, original fallback, R2 operation, or mutation command', () => {
  const result = reconciliation.classifyCompleteReady(readyCommand(), found(state('READY')))
  assert.deepEqual(Object.keys(result).sort(), ['decision', 'safeRetry'])
  assert.equal(JSON.stringify(result).includes('original'), false)
  assert.equal(JSON.stringify(result).includes('cleanup'), false)
  assert.equal(JSON.stringify(result).includes('R2'), false)
  assert.deepEqual(Object.keys(reconciliation).sort(), [
    'classifyClaimProcessing',
    'classifyCompleteFailed',
    'classifyCompleteReady',
    'classifyInitializePending',
    'classifyRetirePreview',
  ])
})
