import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

const gallerySchema = readFileSync(new URL('../migrations/gallery/0001_gallery.sql', import.meta.url), 'utf8')
const ledgerSchema = readFileSync(new URL('./fixtures/gallery-business-idempotency.sql', import.meta.url), 'utf8')
const submissionId = 'submission_123e4567-e89b-12d3-a456-426614174000'
const scope = `submission:${submissionId}`
const digest = 'a'.repeat(64)
const hash = 'c'.repeat(64)
const otherHash = 'd'.repeat(64)
const createdAt = '2026-10-23T00:00:00.000Z'
const leaseAt = '2026-10-23T00:05:00.000Z'
const tokenAt = '2026-10-23T00:15:00.000Z'
const expiresAt = '2026-10-30T00:00:00.000Z'

function database() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(gallerySchema)
  db.exec(ledgerSchema)
  return db
}

function tx(db, callback) {
  db.exec('BEGIN IMMEDIATE')
  try { const value = callback(); db.exec('COMMIT'); return value } catch (error) { db.exec('ROLLBACK'); throw error }
}

function pending(overrides = {}) {
  return {
    operation: 'upload-photo', scopeId: scope, digest, requestHash: hash, status: 'pending',
    resourceId: 'photo_123e4567-e89b-12d3-a456-426614174001', responseJson: null,
    tokenKeyVersion: null, tokenExpiresAt: null, exactObjectKey: null,
    reservationId: 'reservation-00000001', leaseOwnerId: 'lease-owner-00000001',
    generation: 1, leaseExpiresAt: leaseAt,
    failureKind: null, cleanupEligibleAt: null, createdAt, updatedAt: createdAt,
    completedAt: null, expiresAt, ...overrides,
  }
}

function insertLedger(db, overrides = {}) {
  const v = pending(overrides)
  return db.prepare(`INSERT INTO gallery_business_idempotency (
    operation, scope_id, idempotency_key_digest, request_hash, status, resource_id,
    response_json, token_key_version, token_expires_at, exact_object_key, reservation_id, lease_owner_id,
    lease_generation, lease_expires_at, failure_kind, cleanup_eligible_at,
    created_at, updated_at, completed_at, expires_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    v.operation, v.scopeId, v.digest, v.requestHash, v.status, v.resourceId,
    v.responseJson, v.tokenKeyVersion, v.tokenExpiresAt, v.exactObjectKey, v.reservationId, v.leaseOwnerId,
    v.generation, v.leaseExpiresAt, v.failureKind, v.cleanupEligibleAt,
    v.createdAt, v.updatedAt, v.completedAt, v.expiresAt,
  )
}

function insertAttempt(db, generation, key, status = 'claimed', keyDigest = digest, ownerId = `lease-owner-0000000${generation}`) {
  const result = db.prepare(`INSERT INTO gallery_business_idempotency_attempts (
    operation, scope_id, idempotency_key_digest, generation, attempt_id, lease_owner_id,
    exact_object_key, attempt_status, created_at, updated_at
  ) VALUES ('upload-photo', ?, ?, ?, ?, ?, ?, 'claimed', ?, ?)`).run(
    scope, keyDigest, generation, `attempt-${keyDigest.slice(0, 4)}-00000${generation}`,
    ownerId, key, createdAt, createdAt,
  )
  if (status !== 'claimed') {
    db.prepare(`UPDATE gallery_business_idempotency_attempts SET attempt_status = ?, updated_at = ?
      WHERE operation = 'upload-photo' AND scope_id = ? AND idempotency_key_digest = ? AND generation = ?`).run(
      status, createdAt, scope, keyDigest, generation,
    )
  }
  return result
}

function insertSubmission(db, status = 'uploading', revision = 0, count = 2) {
  db.prepare(`INSERT INTO gallery_submissions (
    id, source, status, upload_token_hash, upload_token_expires_at, draft_expires_at,
    expected_photo_count, uploaded_photo_count, uploaded_total_bytes, revision, created_at
  ) VALUES (?, 'fan', ?, ?, ?, ?, ?, ?, 200, ?, ?)`).run(
    submissionId, status, 'f'.repeat(64), tokenAt, tokenAt, count, count, revision, createdAt,
  )
}

function insertPhoto(db, id, order, key) {
  db.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, original_object_key, original_sha256, original_mime_type,
    original_bytes, original_width, original_height, original_orientation,
    active_version, revision, created_at, updated_at
  ) VALUES (?, ?, 'uploading', ?, ?, '2026-01-01', 'Local Test', ?, ?,
    'image/jpeg', 100, 10, 10, 1, 0, 0, ?, ?)`).run(
    id, submissionId, order, `upload-${order}`, key, 'e'.repeat(64), createdAt, createdAt,
  )
}

const createResponse = () => JSON.stringify({
  submissionId, uploadTokenExpiresAt: tokenAt, draftExpiresAt: tokenAt,
  uploadMode: 'one-photo-per-request', maxFileBytes: 10_485_760,
})
const uploadResponse = () => JSON.stringify({
  photoId: 'photo_123e4567-e89b-12d3-a456-426614174001', status: 'uploading', receivedBytes: 100,
})
const finalizeResponse = (ids) => JSON.stringify({ submissionId, status: 'pending', acceptedPhotoIds: ids })

test('canonical scope matches IDEM-1 and rejects raw or uppercase submission identities', () => {
  using db = database()
  insertLedger(db)
  assert.throws(() => insertLedger(db, { digest: '1'.repeat(64), reservationId: 'reservation-raw-scope', scopeId: submissionId }), /CHECK constraint failed/)
  assert.throws(() => insertLedger(db, { digest: '2'.repeat(64), reservationId: 'reservation-upper', scopeId: scope.toUpperCase() }), /CHECK constraint failed/)
  insertLedger(db, {
    operation: 'create-draft', scopeId: 'fan-create-v1', digest: '3'.repeat(64),
    reservationId: 'reservation-create-01', status: 'succeeded', resourceId: submissionId,
    tokenKeyVersion: 'preview-v1', tokenExpiresAt: tokenAt, responseJson: createResponse(),
    leaseExpiresAt: null, completedAt: createdAt,
  })
})

test('constraints validate hashes, timestamps, key version, retention, indexes, and foreign keys', () => {
  using db = database()
  const indexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all()
  assert.match(indexes.find((row) => row.name === 'idx_gallery_business_idempotency_pending_lease').sql, /WHERE status IN/)
  assert.throws(() => insertLedger(db, { digest: 'A'.repeat(64) }), /CHECK constraint failed/)
  assert.throws(() => insertLedger(db, { createdAt: 'not-a-date' }), /CHECK constraint failed/)
  assert.throws(() => insertLedger(db, { generation: 2 }), /initial lease generation must be one/)
  assert.throws(() => insertLedger(db, { leaseExpiresAt: 'not-a-date' }), /CHECK constraint failed/)
  assert.throws(() => insertLedger(db, {
    operation: 'create-draft', scopeId: 'fan-create-v1', digest: '4'.repeat(64),
    reservationId: 'reservation-create-02', status: 'succeeded', resourceId: submissionId,
    tokenKeyVersion: 'bad key', tokenExpiresAt: expiresAt, expiresAt: tokenAt,
    responseJson: createResponse(), leaseExpiresAt: null, completedAt: createdAt,
  }), /CHECK constraint failed/)
  assert.throws(() => db.prepare(`INSERT INTO gallery_business_idempotency_attempts (
    operation, scope_id, idempotency_key_digest, generation, attempt_id, lease_owner_id,
    exact_object_key, attempt_status, created_at, updated_at
  ) VALUES ('upload-photo', ?, ?, 1, 'attempt-orphan-0001', 'lease-owner-orphan01',
    'objects/g1/orphan', 'claimed', ?, ?)`).run(scope, digest, createdAt, createdAt,
  ), /FOREIGN KEY constraint failed/)
})

test('terminal rows and operation identity are immutable', () => {
  using db = database()
  insertLedger(db, {
    operation: 'create-draft', scopeId: 'fan-create-v1', digest: '5'.repeat(64),
    reservationId: 'reservation-final-01', status: 'succeeded', resourceId: submissionId,
    responseJson: createResponse(), tokenKeyVersion: 'preview-v1', tokenExpiresAt: tokenAt,
    leaseExpiresAt: null, completedAt: createdAt,
  })
  const finalDigest = '5'.repeat(64)
  assert.throws(() => db.exec("UPDATE gallery_business_idempotency SET response_json = response_json WHERE idempotency_key_digest = '" + finalDigest + "'"), /terminal business idempotency row/)
  assert.throws(() => db.exec("UPDATE gallery_business_idempotency SET reservation_id = 'reservation-changed' WHERE idempotency_key_digest = '" + finalDigest + "'"), /terminal business idempotency row/)
  assert.throws(() => db.exec("UPDATE gallery_business_idempotency SET status = 'pending', response_json = NULL, completed_at = NULL, lease_expires_at = '2026-10-23T01:00:00.000Z' WHERE idempotency_key_digest = '" + finalDigest + "'"), /invalid business idempotency transition/)
  insertLedger(db)
  assert.throws(() => db.prepare("UPDATE gallery_business_idempotency SET reservation_id = 'reservation-changed' WHERE idempotency_key_digest = ?").run(digest), /immutable business idempotency identity/)
})

test('operation ledgers and upload attempts cannot bypass initial states', () => {
  using db = database()
  assert.throws(() => insertLedger(db, {
    status: 'succeeded', responseJson: uploadResponse(), exactObjectKey: 'originals/photo/g1/direct.jpg',
    leaseExpiresAt: null, completedAt: createdAt,
  }), /upload and finalize ledgers must start pending/)
  assert.throws(() => insertLedger(db, {
    operation: 'finalize-submission', digest: '1'.repeat(64), reservationId: 'direct-finalize-0001',
    status: 'succeeded', resourceId: submissionId, responseJson: finalizeResponse([]),
    leaseExpiresAt: null, completedAt: createdAt,
  }), /upload and finalize ledgers must start pending/)
  insertLedger(db, {
    operation: 'finalize-submission', digest: '2'.repeat(64), reservationId: 'direct-finalize-0002',
    resourceId: submissionId,
  })
  assert.throws(() => db.prepare(`UPDATE gallery_business_idempotency SET status = 'succeeded',
    response_json = ?, completed_at = ?, lease_expires_at = NULL, updated_at = ?
    WHERE idempotency_key_digest = ?`).run(
    finalizeResponse([]), createdAt, createdAt, '2'.repeat(64),
  ), /finalize success has no guarded CAS marker/)
  insertLedger(db)
  assert.throws(() => db.prepare(`INSERT INTO gallery_business_idempotency_attempts (
    operation, scope_id, idempotency_key_digest, generation, attempt_id, lease_owner_id,
    exact_object_key, attempt_status, created_at, updated_at
  ) VALUES ('upload-photo', ?, ?, 1, 'attempt-direct-winner', 'lease-owner-00000001',
    'originals/photo/g1/direct-winner.jpg', 'winner', ?, ?)`).run(scope, digest, createdAt, createdAt),
  /upload attempt must start claimed/)
})

test('lease takeover requires expiry and exactly one generation step', () => {
  using db = database()
  insertLedger(db)
  assert.throws(() => db.prepare(`UPDATE gallery_business_idempotency SET
    lease_owner_id = 'lease-owner-00000002' WHERE idempotency_key_digest = ?`).run(digest),
  /lease owner change requires generation takeover/)
  assert.throws(() => db.prepare(`UPDATE gallery_business_idempotency SET status = 'recovery',
    failure_kind = 'lease-expired', lease_generation = 3, lease_owner_id = 'lease-owner-00000003', updated_at = ?, lease_expires_at = ?
    WHERE idempotency_key_digest = ?`).run('2026-10-23T00:06:00.000Z', '2026-10-23T00:10:00.000Z', digest), /invalid lease generation takeover/)
  assert.throws(() => db.prepare(`UPDATE gallery_business_idempotency SET status = 'recovery',
    failure_kind = 'lease-expired', lease_generation = 2, lease_owner_id = 'lease-owner-00000002', updated_at = ?, lease_expires_at = ?
    WHERE idempotency_key_digest = ?`).run('2026-10-23T00:04:59.999Z', '2026-10-23T00:10:00.000Z', digest), /invalid lease generation takeover/)
  assert.equal(db.prepare(`UPDATE gallery_business_idempotency SET status = 'recovery',
    failure_kind = 'lease-expired', lease_generation = 2, lease_owner_id = 'lease-owner-00000002', updated_at = ?, lease_expires_at = ?
    WHERE idempotency_key_digest = ?`).run('2026-10-23T00:05:00.000Z', '2026-10-23T00:10:00.000Z', digest).changes, 1)
})

test('per-generation keys are immutable, unique, and stale generations cannot win', () => {
  using db = database()
  insertLedger(db)
  insertAttempt(db, 1, 'originals/photo/g1/source.jpg')
  db.prepare(`UPDATE gallery_business_idempotency SET status = 'recovery', failure_kind = 'lease-expired',
    lease_generation = 2, lease_owner_id = 'lease-owner-00000002', updated_at = ?, lease_expires_at = ? WHERE idempotency_key_digest = ?`).run(
    '2026-10-23T00:05:00.000Z', '2026-10-23T00:10:00.000Z', digest,
  )
  insertAttempt(db, 2, 'originals/photo/g2/source.jpg', 'stored', digest, 'lease-owner-00000002')
  assert.throws(() => db.prepare("UPDATE gallery_business_idempotency_attempts SET attempt_status = 'winner' WHERE generation = 1").run(), /stale upload attempt cannot win/)
  assert.equal(db.prepare("UPDATE gallery_business_idempotency_attempts SET attempt_status = 'winner' WHERE generation = 2").run().changes, 1)
  assert.throws(() => db.prepare("UPDATE gallery_business_idempotency_attempts SET exact_object_key = 'originals/photo/g2/changed' WHERE generation = 2").run(), /immutable upload attempt/)
  assert.throws(() => insertAttempt(db, 3, 'originals/photo/g2/source.jpg'), /CHECK constraint failed/)
  const secondDigest = 'b'.repeat(64)
  insertLedger(db, { digest: secondDigest, reservationId: 'reservation-second-ledger' })
  assert.throws(() => insertAttempt(db, 1, 'originals/photo/g1/source.jpg', 'claimed', secondDigest), /UNIQUE constraint failed: gallery_business_idempotency_attempts.exact_object_key/)
  assert.equal(db.prepare(`UPDATE gallery_business_idempotency SET status = 'succeeded',
    response_json = ?, exact_object_key = 'originals/photo/g2/source.jpg', completed_at = ?,
    lease_expires_at = NULL, failure_kind = NULL, updated_at = ?
    WHERE idempotency_key_digest = ? AND lease_generation = 2`).run(
    uploadResponse(), createdAt, '2026-10-23T00:06:00.000Z', digest,
  ).changes, 1)
})

test('ambiguous outcomes enter quarantine and cannot become cleanup eligible', () => {
  using db = database()
  insertLedger(db)
  insertAttempt(db, 1, 'originals/photo/g1/source.jpg', 'put-ambiguous')
  db.prepare(`UPDATE gallery_business_idempotency SET status = 'quarantined',
    failure_kind = 'd1-ambiguous', lease_expires_at = NULL, updated_at = ?
    WHERE idempotency_key_digest = ?`).run(createdAt, digest)
  assert.throws(() => db.prepare(`INSERT INTO gallery_business_idempotency_cleanup (
    operation, scope_id, idempotency_key_digest, generation, exact_object_key,
    cleanup_status, cleanup_generation, cleanup_owner_id, lease_expires_at, created_at, updated_at
  ) VALUES ('upload-photo', ?, ?, 1, ?, 'claimed', 1, 'cleanup-owner-000001', ?, ?, ?)`).run(
    scope, digest, 'originals/photo/g1/source.jpg', leaseAt, createdAt, createdAt,
  ), /object is not eligible for cleanup/)
})

test('cleanup requires explicit business failure, eligibility, and attempt ownership', () => {
  using db = database()
  insertLedger(db)
  insertAttempt(db, 1, 'originals/photo/g1/source.jpg')
  db.prepare(`UPDATE gallery_business_idempotency SET status = 'failed', failure_kind = 'business-failure',
    cleanup_eligible_at = ?, completed_at = ?, lease_expires_at = NULL, updated_at = ?
    WHERE idempotency_key_digest = ?`).run(createdAt, createdAt, createdAt, digest)
  db.prepare("UPDATE gallery_business_idempotency_attempts SET attempt_status = 'cleanup-eligible' WHERE generation = 1").run()
  assert.equal(db.prepare(`INSERT INTO gallery_business_idempotency_cleanup (
    operation, scope_id, idempotency_key_digest, generation, exact_object_key,
    cleanup_status, cleanup_generation, cleanup_owner_id, lease_expires_at, created_at, updated_at
  ) VALUES ('upload-photo', ?, ?, 1, ?, 'claimed', 1, 'cleanup-owner-000001', ?, ?, ?)`).run(
    scope, digest, 'originals/photo/g1/source.jpg', leaseAt, createdAt, createdAt,
  ).changes, 1)
  assert.throws(() => db.prepare(`UPDATE gallery_business_idempotency_cleanup SET
    cleanup_generation = 3, cleanup_owner_id = 'cleanup-owner-000003', updated_at = '2026-10-23T00:06:00.000Z',
    lease_expires_at = '2026-10-23T00:10:00.000Z' WHERE generation = 1`).run(),
  /invalid cleanup generation takeover/)
  assert.throws(() => db.prepare(`UPDATE gallery_business_idempotency_cleanup SET
    cleanup_generation = 2, cleanup_owner_id = 'cleanup-owner-000002', updated_at = '2026-10-23T00:04:59.999Z',
    lease_expires_at = '2026-10-23T00:10:00.000Z' WHERE generation = 1`).run(),
  /invalid cleanup generation takeover/)
  assert.equal(db.prepare(`UPDATE gallery_business_idempotency_cleanup SET
    cleanup_generation = 2, cleanup_owner_id = 'cleanup-owner-000002', updated_at = '2026-10-23T00:05:00.000Z',
    lease_expires_at = '2026-10-23T00:10:00.000Z' WHERE generation = 1`).run().changes, 1)
  assert.equal(db.prepare(`UPDATE gallery_business_idempotency_cleanup SET cleanup_status = 'deleted',
    lease_expires_at = NULL, completed_at = '2026-10-23T00:06:00.000Z',
    updated_at = '2026-10-23T00:06:00.000Z'
    WHERE generation = 1 AND cleanup_generation = 1 AND cleanup_owner_id = 'cleanup-owner-000001'`).run().changes, 0)
  assert.equal(db.prepare(`UPDATE gallery_business_idempotency_cleanup SET cleanup_status = 'deleted',
    lease_expires_at = NULL, completed_at = '2026-10-23T00:06:00.000Z',
    updated_at = '2026-10-23T00:06:00.000Z'
    WHERE generation = 1 AND cleanup_generation = 2 AND cleanup_owner_id = 'cleanup-owner-000002'`).run().changes, 1)
  assert.throws(() => db.prepare(`UPDATE gallery_business_idempotency_cleanup SET
    updated_at = '2026-10-23T00:07:00.000Z' WHERE generation = 1`).run(), /terminal cleanup row/)
  assert.throws(() => db.prepare(`INSERT INTO gallery_business_idempotency_cleanup (
    operation, scope_id, idempotency_key_digest, generation, exact_object_key,
    cleanup_status, cleanup_generation, cleanup_owner_id, lease_expires_at, created_at, updated_at
  ) VALUES ('upload-photo', ?, ?, 2, 'originals/photo/g2/source.jpg', 'claimed', 1,
    'cleanup-owner-000003', ?, ?, ?)`).run(
    scope, digest, leaseAt, createdAt, createdAt,
  ), /FOREIGN KEY constraint failed|object is not eligible for cleanup/)
})

test('cleanup must start claimed and blocks later photo inserts and object-key updates', () => {
  using db = database()
  insertLedger(db)
  insertAttempt(db, 1, 'originals/photo/g1/cleanup-target.jpg')
  db.prepare(`UPDATE gallery_business_idempotency SET status = 'failed', failure_kind = 'business-failure',
    cleanup_eligible_at = ?, completed_at = ?, lease_expires_at = NULL, updated_at = ?
    WHERE idempotency_key_digest = ?`).run(createdAt, createdAt, createdAt, digest)
  db.prepare("UPDATE gallery_business_idempotency_attempts SET attempt_status = 'cleanup-eligible' WHERE generation = 1").run()
  assert.throws(() => db.prepare(`INSERT INTO gallery_business_idempotency_cleanup (
    operation, scope_id, idempotency_key_digest, generation, exact_object_key, cleanup_status,
    cleanup_generation, cleanup_owner_id, lease_expires_at, created_at, updated_at, completed_at
  ) VALUES ('upload-photo', ?, ?, 1, ?, 'deleted', 1, 'cleanup-owner-direct01', NULL, ?, ?, ?)`).run(
    scope, digest, 'originals/photo/g1/cleanup-target.jpg', createdAt, createdAt, createdAt,
  ), /cleanup must start claimed/)
  db.prepare(`INSERT INTO gallery_business_idempotency_cleanup (
    operation, scope_id, idempotency_key_digest, generation, exact_object_key, cleanup_status,
    cleanup_generation, cleanup_owner_id, lease_expires_at, created_at, updated_at
  ) VALUES ('upload-photo', ?, ?, 1, ?, 'claimed', 1, 'cleanup-owner-current1', ?, ?, ?)`).run(
    scope, digest, 'originals/photo/g1/cleanup-target.jpg', leaseAt, createdAt, createdAt,
  )
  insertSubmission(db, 'uploading', 0, 1)
  insertPhoto(db, 'photo_123e4567-e89b-12d3-a456-426614174009', 0, 'originals/photo/g1/other.jpg')
  assert.throws(() => db.prepare(`UPDATE gallery_photos SET original_object_key = ? WHERE id = ?`).run(
    'originals/photo/g1/cleanup-target.jpg', 'photo_123e4567-e89b-12d3-a456-426614174009',
  ), /object is owned by cleanup/)
  assert.throws(() => insertPhoto(db, 'photo_123e4567-e89b-12d3-a456-426614174008', 1,
    'originals/photo/g1/cleanup-target.jpg'), /object is owned by cleanup/)
})

test('exact response schemas reject unknown fields and nested secrets', () => {
  using db = database()
  const base = {
    operation: 'create-draft', scopeId: 'fan-create-v1', status: 'succeeded',
    resourceId: submissionId, tokenKeyVersion: 'preview-v1', tokenExpiresAt: tokenAt,
    leaseExpiresAt: null, completedAt: createdAt,
  }
  assert.throws(() => insertLedger(db, { ...base, digest: '6'.repeat(64), reservationId: 'response-extra-001', responseJson: JSON.stringify({ ...JSON.parse(createResponse()), extra: true }) }), /invalid replay response schema/)
  assert.throws(() => insertLedger(db, { ...base, digest: '7'.repeat(64), reservationId: 'response-secret-01', responseJson: JSON.stringify({ ...JSON.parse(createResponse()), nested: { secret: 'synthetic' } }) }), /invalid replay response schema/)
  insertLedger(db, { ...base, digest: '8'.repeat(64), reservationId: 'response-valid-001', responseJson: createResponse() })
})

test('response schemas reject duplicate, missing, null, mismatched, and malformed values', () => {
  using db = database()
  const base = {
    operation: 'create-draft', scopeId: 'fan-create-v1', status: 'succeeded',
    resourceId: submissionId, tokenKeyVersion: 'preview-v1', tokenExpiresAt: tokenAt,
    leaseExpiresAt: null, completedAt: createdAt,
  }
  const duplicateMissing = `{"submissionId":"${submissionId}","submissionId":"${submissionId}",`+
    `"uploadTokenExpiresAt":"${tokenAt}","draftExpiresAt":"${tokenAt}","uploadMode":"one-photo-per-request"}`
  assert.throws(() => insertLedger(db, { ...base, digest: '1'.repeat(64), reservationId: 'response-duplicate01',
    responseJson: duplicateMissing }), /invalid replay response schema/)
  assert.throws(() => insertLedger(db, { ...base, digest: '2'.repeat(64), reservationId: 'response-missing-001',
    responseJson: JSON.stringify({ submissionId, uploadTokenExpiresAt: tokenAt, draftExpiresAt: tokenAt,
      uploadMode: 'one-photo-per-request' }) }), /invalid replay response schema/)
  assert.throws(() => insertLedger(db, { ...base, digest: '3'.repeat(64), reservationId: 'response-null-00001',
    responseJson: JSON.stringify({ ...JSON.parse(createResponse()), maxFileBytes: null }) }),
  /invalid replay response schema/)
  assert.throws(() => insertLedger(db, { ...base, digest: '4'.repeat(64), reservationId: 'response-identity01',
    responseJson: JSON.stringify({ ...JSON.parse(createResponse()), submissionId: 'submission_123e4567-e89b-12d3-a456-426614174099' }) }),
  /invalid replay response schema/)

  insertLedger(db, { operation: 'finalize-submission', digest: '5'.repeat(64),
    reservationId: 'response-final-pend', resourceId: submissionId })
  insertSubmission(db, 'pending')
  db.prepare('UPDATE gallery_submissions SET last_mutation_id = ? WHERE id = ?').run(
    'mutation-response-final-pend', submissionId,
  )
  db.prepare(`INSERT INTO gallery_audit_log (
    id, actor_type, action, submission_id, idempotency_key, details_json, created_at
  ) VALUES ('audit-response-final', 'fan', 'submission.finalized', ?, ?, '{}', ?)`).run(
    submissionId, `biz.v1.finalize.${'5'.repeat(64)}`, createdAt,
  )
  assert.throws(() => db.prepare(`UPDATE gallery_business_idempotency SET status = 'succeeded',
    response_json = ?, completed_at = ?, lease_expires_at = NULL, updated_at = ?
    WHERE idempotency_key_digest = ?`).run(
    JSON.stringify({ submissionId, status: 'completed', acceptedPhotoIds: [] }), createdAt, createdAt, '5'.repeat(64),
  ), /invalid replay response schema/)
  assert.throws(() => db.prepare(`UPDATE gallery_business_idempotency SET status = 'succeeded',
    response_json = ?, completed_at = ?, lease_expires_at = NULL, updated_at = ?
    WHERE idempotency_key_digest = ?`).run(
    finalizeResponse(['photo_123e4567-e89b-12d3-a456-426614174001', 'photo_123e4567-e89b-12d3-a456-426614174001']),
    createdAt, createdAt, '5'.repeat(64),
  ), /invalid replay response schema/)
})

test('invalid ledger and attempt state transitions fail for the intended trigger', () => {
  using db = database()
  insertLedger(db)
  insertAttempt(db, 1, 'originals/photo/g1/state.jpg')
  assert.throws(() => db.prepare("UPDATE gallery_business_idempotency_attempts SET attempt_status = 'winner' WHERE generation = 1").run(),
    /invalid upload attempt transition/)
  db.prepare(`UPDATE gallery_business_idempotency SET status = 'quarantined', failure_kind = 'd1-ambiguous',
    lease_expires_at = NULL, updated_at = ? WHERE idempotency_key_digest = ?`).run(createdAt, digest)
  assert.throws(() => db.prepare(`UPDATE gallery_business_idempotency SET status = 'recovery',
    failure_kind = 'lease-expired', lease_expires_at = ?, updated_at = ?
    WHERE idempotency_key_digest = ?`).run(
    leaseAt, createdAt, digest,
  ), /invalid business idempotency transition/)
})

function guardedFinalize(db, { keyDigest, requestHash, expectedRevision, photoIds, reservation }) {
  if (new Set(photoIds).size !== photoIds.length) return 'INVALID_REQUEST'
  const existing = db.prepare(`SELECT request_hash, status FROM gallery_business_idempotency
    WHERE operation = 'finalize-submission' AND scope_id = ? AND idempotency_key_digest = ?`).get(scope, keyDigest)
  if (existing) return existing.request_hash === requestHash && existing.status === 'succeeded' ? 'REPLAY' : 'CONFLICT'
  if (db.prepare('SELECT status FROM gallery_submissions WHERE id = ?').get(submissionId)?.status === 'pending') return 'ALREADY_FINALIZED'
  const marks = photoIds.map(() => '?').join(', ')
  const mutation = `mutation-${reservation}`
  tx(db, () => {
    db.prepare(`INSERT INTO gallery_business_idempotency (
      operation, scope_id, idempotency_key_digest, request_hash, status, resource_id,
      reservation_id, lease_owner_id, lease_generation, lease_expires_at, created_at, updated_at, expires_at
    ) SELECT 'finalize-submission', ?, ?, ?, 'pending', ?, ?, ?, 1, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM gallery_submissions
        WHERE id = ? AND revision = ? AND status = 'uploading')
      AND (SELECT count(*) FROM gallery_photos WHERE submission_id = ? AND status = 'uploading') = ?
      AND NOT EXISTS (SELECT 1 FROM gallery_photos
        WHERE submission_id = ? AND status = 'uploading' AND id NOT IN (${marks}))
    `).run(scope, keyDigest, requestHash, submissionId, reservation, `owner-${reservation}`,
      leaseAt, createdAt, createdAt,
      expiresAt, submissionId, expectedRevision, submissionId, photoIds.length, submissionId, ...photoIds)
    db.prepare(`UPDATE gallery_submissions SET status = 'pending', finalized_at = ?,
      upload_token_consumed_at = ?, revision = revision + 1, last_mutation_id = ?
      WHERE id = ? AND revision = ? AND status = 'uploading'
        AND EXISTS (SELECT 1 FROM gallery_business_idempotency
          WHERE operation = 'finalize-submission' AND scope_id = ?
            AND idempotency_key_digest = ? AND status = 'pending' AND reservation_id = ?)
    `).run(createdAt, createdAt, mutation, submissionId, expectedRevision, scope, keyDigest, reservation)
    db.prepare(`UPDATE gallery_photos SET status = 'pending', revision = revision + 1,
      last_mutation_id = ?, updated_at = ? WHERE submission_id = ? AND id IN (${marks})
      AND EXISTS (SELECT 1 FROM gallery_submissions WHERE id = ? AND last_mutation_id = ?)
    `).run(mutation, createdAt, submissionId, ...photoIds, submissionId, mutation)
    db.prepare(`INSERT INTO gallery_audit_log (
      id, actor_type, action, submission_id, idempotency_key, details_json, created_at
    ) SELECT ?, 'fan', 'submission.finalized', ?, ?, '{}', ?
      WHERE EXISTS (SELECT 1 FROM gallery_submissions WHERE id = ? AND last_mutation_id = ?)
    `).run(`audit-${reservation}`, submissionId, `biz.v1.finalize.${keyDigest}`, createdAt, submissionId, mutation)
    db.prepare(`UPDATE gallery_business_idempotency SET status = 'succeeded', response_json = ?,
      completed_at = ?, lease_expires_at = NULL, updated_at = ?
      WHERE operation = 'finalize-submission' AND scope_id = ? AND idempotency_key_digest = ?
        AND reservation_id = ? AND status = 'pending'
        AND EXISTS (SELECT 1 FROM gallery_submissions WHERE id = ? AND last_mutation_id = ?)
    `).run(finalizeResponse([...photoIds].sort()), createdAt, createdAt, scope, keyDigest,
      reservation, submissionId, mutation)
  })
  return db.prepare(`SELECT status FROM gallery_business_idempotency
    WHERE operation = 'finalize-submission' AND scope_id = ? AND idempotency_key_digest = ?`).get(scope, keyDigest)?.status === 'succeeded'
    ? 'SUCCEEDED' : 'NOT_APPLIED'
}

function finalizedDatabase() {
  const db = database()
  insertSubmission(db)
  insertPhoto(db, 'photo_123e4567-e89b-12d3-a456-426614174001', 0, 'originals/final/g1/a.jpg')
  insertPhoto(db, 'photo_123e4567-e89b-12d3-a456-426614174002', 1, 'originals/final/g1/b.jpg')
  return db
}

test('D1-compatible guarded SQL finalizes an exact multi-photo set and replays once', () => {
  using db = finalizedDatabase()
  const ids = ['photo_123e4567-e89b-12d3-a456-426614174002', 'photo_123e4567-e89b-12d3-a456-426614174001']
  assert.equal(guardedFinalize(db, { keyDigest: digest, requestHash: hash, expectedRevision: 0, photoIds: ids, reservation: 'finalize-reserve-01' }), 'SUCCEEDED')
  assert.equal(guardedFinalize(db, { keyDigest: digest, requestHash: hash, expectedRevision: 0, photoIds: ids, reservation: 'finalize-reserve-01' }), 'REPLAY')
  assert.equal(guardedFinalize(db, { keyDigest: digest, requestHash: otherHash, expectedRevision: 0, photoIds: ids, reservation: 'finalize-reserve-02' }), 'CONFLICT')
  assert.equal(db.prepare("SELECT count(*) AS n FROM gallery_audit_log WHERE action = 'submission.finalized'").get().n, 1)
  assert.deepEqual(db.prepare('SELECT status FROM gallery_photos ORDER BY id').all().map((r) => r.status), ['pending', 'pending'])
})

test('guarded finalize leaves no ledger success or audit on CAS or exact-set mismatch', () => {
  for (const scenario of [
    { expectedRevision: 9, ids: ['photo_123e4567-e89b-12d3-a456-426614174001', 'photo_123e4567-e89b-12d3-a456-426614174002'] },
    { expectedRevision: 0, ids: ['photo_123e4567-e89b-12d3-a456-426614174001'] },
    { expectedRevision: 0, ids: ['photo_123e4567-e89b-12d3-a456-426614174001', 'photo_123e4567-e89b-12d3-a456-426614174099'] },
  ]) {
    using db = finalizedDatabase()
    assert.equal(guardedFinalize(db, { keyDigest: digest, requestHash: hash, expectedRevision: scenario.expectedRevision, photoIds: scenario.ids, reservation: 'finalize-reject-01' }), 'NOT_APPLIED')
    assert.equal(db.prepare("SELECT count(*) AS n FROM gallery_business_idempotency WHERE operation = 'finalize-submission'").get().n, 0)
    assert.equal(db.prepare("SELECT count(*) AS n FROM gallery_audit_log WHERE action = 'submission.finalized'").get().n, 0)
    assert.deepEqual(db.prepare('SELECT status FROM gallery_photos ORDER BY id').all().map((r) => r.status), ['uploading', 'uploading'])
  }
  using duplicateDb = finalizedDatabase()
  assert.equal(guardedFinalize(duplicateDb, { keyDigest: digest, requestHash: hash, expectedRevision: 0,
    photoIds: ['photo_123e4567-e89b-12d3-a456-426614174001', 'photo_123e4567-e89b-12d3-a456-426614174001'], reservation: 'finalize-duplicate' }), 'INVALID_REQUEST')
})

test('failed transaction rolls back create ledger, submission, and audit', () => {
  using db = database()
  assert.throws(() => tx(db, () => {
    insertSubmission(db, 'draft', 0, 1)
    insertLedger(db, {
      operation: 'create-draft', scopeId: 'fan-create-v1', digest: '9'.repeat(64),
      reservationId: 'reservation-create-03', status: 'succeeded', resourceId: submissionId,
      tokenKeyVersion: 'preview-v1', tokenExpiresAt: tokenAt, responseJson: createResponse(),
      leaseExpiresAt: null, completedAt: createdAt,
    })
    db.exec('INSERT INTO missing_table VALUES (1)')
  }), /no such table/)
  assert.equal(db.prepare('SELECT count(*) AS n FROM gallery_submissions').get().n, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM gallery_business_idempotency').get().n, 0)
})
