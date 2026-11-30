import assert from 'node:assert/strict'
import test from 'node:test'
import {
  GALLERY_ADMIN_PREVIEW_RESPONSE_POLICY,
  buildGalleryAdminPreviewObjectKey,
  isCanonicalGalleryAdminPreviewAttemptId,
  isCanonicalGalleryPhotoId,
  isGalleryAdminPreviewReady,
  isGalleryAdminPreviewVersion,
  isValidGalleryAdminPreviewTransition,
  parseGalleryAdminPreviewMetadataRow,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewModel.ts'

const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174000'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174001'
const CREATED_AT = '2026-10-24T00:00:00.000Z'
const UPDATED_AT = '2026-10-24T00:01:00.000Z'

function key(version = 1, attemptId = ATTEMPT_ID) {
  return `admin-preview/${PHOTO_ID}/v${version}/${attemptId}/preview.webp`
}

function row(overrides = {}) {
  return {
    photoId: PHOTO_ID,
    photoStatus: 'pending',
    status: 'READY',
    version: 1,
    attemptId: ATTEMPT_ID,
    objectKey: key(),
    mimeType: 'image/webp',
    byteLength: 1024,
    width: 480,
    height: 320,
    sourceSha256: 'a'.repeat(64),
    claimedSourceSha256: 'a'.repeat(64),
    errorCode: null,
    createdAt: CREATED_AT,
    updatedAt: UPDATED_AT,
    completedAt: UPDATED_AT,
    ...overrides,
  }
}

function pending(overrides = {}) {
  return row({
    status: 'PENDING', version: 1, attemptId: null, objectKey: null, mimeType: null,
    byteLength: null, width: null, height: null, sourceSha256: null,
    claimedSourceSha256: null,
    completedAt: null, updatedAt: CREATED_AT, ...overrides,
  })
}

function processing(version = 2, overrides = {}) {
  const attemptId = overrides.attemptId ?? ATTEMPT_ID
  return row({
    status: 'PROCESSING', version, attemptId,
    objectKey: key(version, attemptId), mimeType: null, byteLength: null,
    width: null, height: null, sourceSha256: null, claimedSourceSha256: 'a'.repeat(64),
    completedAt: null,
    ...overrides,
  })
}

function failed(version = 1, overrides = {}) {
  const attemptId = overrides.attemptId ?? ATTEMPT_ID
  return processing(version, { status: 'FAILED', errorCode: 'WORKER_FAILED', ...overrides, attemptId })
}

test('canonical photo and attempt IDs require lowercase UUID v4 identities', () => {
  assert.equal(isCanonicalGalleryPhotoId(PHOTO_ID), true)
  assert.equal(isCanonicalGalleryAdminPreviewAttemptId(ATTEMPT_ID), true)
  for (const value of [
    'photo_test', 'photo_123e4567-e89b-12d3-a456-426614174000',
    'photo_123E4567-e89b-42d3-a456-426614174000', '../photo', '', null,
  ]) assert.equal(isCanonicalGalleryPhotoId(value), false)
  for (const value of [
    'attempt_test', 'attempt_123e4567-e89b-42d3-7456-426614174001',
    'attempt_123e4567/e89b/42d3/a456/426614174001', '', undefined,
  ]) assert.equal(isCanonicalGalleryAdminPreviewAttemptId(value), false)
})

test('preview versions are positive safe integers', () => {
  for (const value of [1, 2, Number.MAX_SAFE_INTEGER]) assert.equal(isGalleryAdminPreviewVersion(value), true)
  for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1']) {
    assert.equal(isGalleryAdminPreviewVersion(value), false)
  }
})

test('object key builder returns only the immutable canonical private key', () => {
  assert.equal(buildGalleryAdminPreviewObjectKey(PHOTO_ID, 1, ATTEMPT_ID), key())
  for (const args of [
    ['../photo', 1, ATTEMPT_ID],
    [PHOTO_ID, 0, ATTEMPT_ID],
    [PHOTO_ID, 1, '../attempt'],
    [`${PHOTO_ID}/escape`, 1, ATTEMPT_ID],
  ]) assert.throws(() => buildGalleryAdminPreviewObjectKey(...args), TypeError)
})

test('READY exact-schema row is parsed and eligible without mutating input', () => {
  const input = row()
  const before = structuredClone(input)
  const parsed = parseGalleryAdminPreviewMetadataRow(input)
  assert.equal(isGalleryAdminPreviewReady(parsed), true)
  assert.deepEqual(input, before)
  assert.notEqual(parsed, input)
  assert.equal(Object.isFrozen(parsed), true)
})

test('missing and extra row fields are rejected', () => {
  const missing = row()
  delete missing.width
  assert.throws(() => parseGalleryAdminPreviewMetadataRow(missing), TypeError)
  const missingClaimedSource = row()
  delete missingClaimedSource.claimedSourceSha256
  assert.throws(() => parseGalleryAdminPreviewMetadataRow(missingClaimedSource), TypeError)
  assert.throws(() => parseGalleryAdminPreviewMetadataRow({ ...row(), originalObjectKey: 'originals/private' }), TypeError)
})

test('READY eligibility rejects every malformed output field and object-key mismatch', () => {
  for (const overrides of [
    { photoStatus: 'approved' }, { status: 'PROCESSING' }, { attemptId: null },
    { objectKey: `${key()}-attacker` }, { mimeType: 'image/png' },
    { byteLength: 0 }, { byteLength: 4 * 1024 * 1024 + 1 }, { byteLength: 1.5 },
    { width: 0 }, { width: 481 }, { height: -1 }, { height: 481 },
    { sourceSha256: 'A'.repeat(64) }, { claimedSourceSha256: 'b'.repeat(64) },
    { errorCode: 'WORKER_FAILED' },
    { completedAt: null }, { createdAt: '2026-02-30T00:00:00.000Z' },
    { updatedAt: '2026-10-23T23:59:59.999Z' },
    { completedAt: '2026-10-24T00:02:00.000Z' },
  ]) assert.equal(isGalleryAdminPreviewReady(row(overrides)), false, JSON.stringify(overrides))
})

test('parser accepts null-prototype data but rejects altered prototypes and accessors', () => {
  const nullPrototype = Object.assign(Object.create(null), row())
  assert.equal(isGalleryAdminPreviewReady(parseGalleryAdminPreviewMetadataRow(nullPrototype)), true)

  const alteredPrototype = Object.assign(Object.create({ polluted: true }), row())
  assert.throws(() => parseGalleryAdminPreviewMetadataRow(alteredPrototype), TypeError)

  for (const field of ['width', 'claimedSourceSha256']) {
    for (const accessor of ['get', 'set']) {
      const candidate = row()
      let invoked = false
      Object.defineProperty(candidate, field, {
        enumerable: true,
        configurable: true,
        [accessor]: accessor === 'get'
          ? () => { invoked = true; return field === 'width' ? 480 : 'a'.repeat(64) }
          : () => { invoked = true },
      })
      assert.throws(() => parseGalleryAdminPreviewMetadataRow(candidate), TypeError)
      assert.equal(invoked, false)
    }
  }
})

test('non-READY rows may retain exact cleanup identity but are never eligible', () => {
  for (const candidate of [pending(), processing(), failed(), row({ status: 'RETIRED' })]) {
    const parsed = parseGalleryAdminPreviewMetadataRow(candidate)
    assert.equal(isGalleryAdminPreviewReady(parsed), false)
  }
  assert.throws(() => parseGalleryAdminPreviewMetadataRow(row({
    status: 'RETIRED', objectKey: 'admin-preview/attacker/preview.webp',
  })), TypeError)
})

test('parser rejects invalid MIME, dimensions, bytes, SHA-256 and timestamps', () => {
  for (const overrides of [
    { mimeType: 'image/jpeg' }, { byteLength: NaN }, { width: Infinity },
    { height: 0 }, { sourceSha256: 'f'.repeat(63) },
    { claimedSourceSha256: 'A'.repeat(64) }, { claimedSourceSha256: 'f'.repeat(63) },
    { updatedAt: '2026-10-24T00:01:00Z' },
    { completedAt: '2026-10-24T24:00:00.000Z' },
  ]) assert.throws(() => parseGalleryAdminPreviewMetadataRow(row(overrides)), TypeError)
})

test('only approved transition graph edges are accepted', () => {
  const pendingRow = parseGalleryAdminPreviewMetadataRow(pending())
  const processingRow = parseGalleryAdminPreviewMetadataRow(processing())
  const readyRow = parseGalleryAdminPreviewMetadataRow(row({ version: 2, objectKey: key(2) }))
  const failedRow = parseGalleryAdminPreviewMetadataRow(failed(2))
  const retiredRow = parseGalleryAdminPreviewMetadataRow(row({ status: 'RETIRED', version: 2, objectKey: key(2) }))

  assert.equal(isValidGalleryAdminPreviewTransition(pendingRow, processingRow), true)
  assert.equal(isValidGalleryAdminPreviewTransition(processingRow, readyRow), true)
  assert.equal(isValidGalleryAdminPreviewTransition(processingRow, failedRow), true)
  assert.equal(isValidGalleryAdminPreviewTransition(processingRow, {
    ...readyRow, claimedSourceSha256: 'b'.repeat(64), sourceSha256: 'b'.repeat(64),
  }), false)
  assert.equal(isValidGalleryAdminPreviewTransition(failedRow, processing(3)), false)
  for (const current of [pendingRow, processingRow, readyRow, failedRow]) {
    assert.equal(isValidGalleryAdminPreviewTransition(current, {
      ...current, status: 'RETIRED', updatedAt: UPDATED_AT,
    }), true)
    assert.equal(isValidGalleryAdminPreviewTransition(current, {
      ...current, status: 'RETIRED', updatedAt: UPDATED_AT,
      claimedSourceSha256: 'b'.repeat(64),
    }), false)
  }
  assert.equal(isValidGalleryAdminPreviewTransition(readyRow, processing(3)), false)
  assert.equal(isValidGalleryAdminPreviewTransition(retiredRow, processing(3)), false)
  assert.equal(isValidGalleryAdminPreviewTransition(pendingRow, readyRow), false)
})

test('initial and transition versions are exact and cannot overflow or jump', () => {
  assert.throws(() => parseGalleryAdminPreviewMetadataRow(pending({ version: 2 })), TypeError)
  assert.equal(isValidGalleryAdminPreviewTransition(pending(), processing(2)), true)
  assert.equal(isValidGalleryAdminPreviewTransition(pending(), processing(3)), false)
  assert.equal(isValidGalleryAdminPreviewTransition(
    pending({ version: Number.MAX_SAFE_INTEGER }),
    processing(Number.MAX_SAFE_INTEGER),
  ), false)
})

test('stale attempts, version rollback and non-pending completion fail closed', () => {
  const current = processing(3)
  const otherAttempt = 'attempt_123e4567-e89b-42d3-a456-426614174002'
  assert.equal(isValidGalleryAdminPreviewTransition(current, row({ version: 3, attemptId: otherAttempt, objectKey: key(3, otherAttempt) })), false)
  assert.equal(isValidGalleryAdminPreviewTransition(current, row({ version: 2, objectKey: key(2) })), false)
  assert.equal(isValidGalleryAdminPreviewTransition(current, row({ version: 3, objectKey: key(3), photoStatus: 'approved' })), false)
  assert.equal(isValidGalleryAdminPreviewTransition(failed(3), processing(2)), false)
  assert.equal(isValidGalleryAdminPreviewTransition(current, {
    ...current, status: 'RETIRED', version: 4, objectKey: key(4),
  }), false)
  assert.equal(isValidGalleryAdminPreviewTransition(current, {
    ...row({ version: 3, objectKey: key(3) }), width: 0,
  }), false)
})

test('response policy is B-only and cannot select or fall back to an original', () => {
  assert.deepEqual(GALLERY_ADMIN_PREVIEW_RESPONSE_POLICY, {
    source: 'METADATA_FREE_WEBP_DERIVATIVE',
    mimeType: 'image/webp',
    originalFallback: false,
    clientSelectableSource: false,
  })
  assert.equal(JSON.stringify(GALLERY_ADMIN_PREVIEW_RESPONSE_POLICY).includes('originalObjectKey'), false)
})

test('different attempts always produce different immutable keys', () => {
  const otherAttempt = 'attempt_123e4567-e89b-42d3-a456-426614174002'
  assert.notEqual(key(2, ATTEMPT_ID), key(2, otherAttempt))
})
