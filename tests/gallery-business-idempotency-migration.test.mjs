import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

const migration1 = readFileSync(new URL('../migrations/gallery/0001_gallery.sql', import.meta.url), 'utf8')
const migration2 = readFileSync(new URL('../migrations/gallery/0002_gallery_business_idempotency.sql', import.meta.url), 'utf8')

const submissionId = 'submission_123e4567-e89b-42d3-a456-426614174000'
const scopeId = `submission:${submissionId}`
const createdAt = '2026-10-23T00:00:00.000Z'
const authorizedAt = '2026-10-23T00:01:00.000Z'
const leaseAt = '2026-10-23T00:05:00.000Z'
const expiresAt = '2026-11-23T00:00:00.000Z'
const digest = 'a'.repeat(64)
const requestHash = 'b'.repeat(64)

function database() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(migration1)
  db.exec(migration2)
  return db
}

function seedSubmission(db) {
  db.prepare(`INSERT INTO gallery_submissions (
    id, source, status, upload_token_hash, upload_token_expires_at, draft_expires_at,
    expected_photo_count, uploaded_photo_count, uploaded_total_bytes, revision, created_at
  ) VALUES (?, 'fan', 'draft', ?, ?, ?, 1, 0, 0, 0, ?)`)
    .run(submissionId, 'd'.repeat(64), '2026-10-24T00:00:00.000Z', '2026-10-25T00:00:00.000Z', createdAt)
}

function seedAudit(db, id = 'audit_1234567890123456') {
  db.prepare(`INSERT INTO gallery_audit_log (
    id, actor_type, action, submission_id, request_id, details_json, created_at
  ) VALUES (?, 'fan', 'submission.created', ?, 'request_1234567890123456', '{}', ?)`)
    .run(id, submissionId, createdAt)
}

function insertLedger(db, overrides = {}) {
  const value = {
    operation: 'upload-photo', scopeId, digest, requestHash, status: 'PENDING',
    resourceId: null, mutationId: null,
    auditId: null, tokenKeyVersion: null, tokenExpiresAt: null, winnerGeneration: null,
    winnerObjectKey: null, failureKind: null, completedAt: null,
    createdAt, updatedAt: createdAt, expiresAt, clockFloorAt: createdAt, ...overrides,
  }
  return db.prepare(`INSERT INTO gallery_business_idempotency (
    operation, scope_id, idempotency_key_digest, request_hash, status, resource_id,
    mutation_id, audit_id, token_key_version, token_expires_at, winner_generation,
    winner_object_key, failure_kind, created_at, updated_at, completed_at, expires_at,
    clock_floor_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(value.operation, value.scopeId, value.digest, value.requestHash, value.status,
      value.resourceId, value.mutationId, value.auditId, value.tokenKeyVersion,
      value.tokenExpiresAt, value.winnerGeneration, value.winnerObjectKey,
      value.failureKind, value.createdAt, value.updatedAt, value.completedAt,
      value.expiresAt, value.clockFloorAt)
}

function insertAttempt(db, overrides = {}) {
  const value = {
    generation: 1, attemptId: 'attempt_1234567890123456', ownerId: 'owner_1234567890123456',
    key: 'originals/submission/photo/g1/source.jpg', outcome: 'FAILED',
    status: 'CLEANUP_ELIGIBLE', ...overrides,
  }
  return db.prepare(`INSERT INTO gallery_business_idempotency_attempts (
    operation, scope_id, idempotency_key_digest, generation, attempt_id, submission_id,
    owner_id, lease_expires_at, exact_object_key, put_outcome, attempt_status,
    created_at, updated_at
  ) VALUES ('upload-photo', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(scopeId, digest, value.generation, value.attemptId, submissionId, value.ownerId,
      leaseAt, value.key, value.outcome, value.status, createdAt, createdAt)
}

function insertCleanup(db, overrides = {}) {
  const value = {
    status: 'CLAIMED', ownerId: 'cleaner_1234567890123456', generation: 1,
    leaseExpiresAt: leaseAt, authorizedAt: null, authorizedOwner: null,
    authorizedGeneration: null, failureKind: null, completedAt: null, ...overrides,
  }
  return db.prepare(`INSERT INTO gallery_business_idempotency_cleanup (
    operation, scope_id, idempotency_key_digest, attempt_generation, exact_object_key,
    cleanup_status, cleanup_owner_id, cleanup_generation, lease_expires_at,
    delete_authorized_at, delete_authorized_owner_id, delete_authorized_generation,
    failure_kind, created_at, updated_at, completed_at, clock_floor_at
  ) VALUES ('upload-photo', ?, ?, 1, 'originals/submission/photo/g1/source.jpg',
    ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(scopeId, digest, value.status, value.ownerId, value.generation,
      value.leaseExpiresAt, value.authorizedAt, value.authorizedOwner,
      value.authorizedGeneration, value.failureKind, createdAt, createdAt,
      value.completedAt, createdAt)
}

function authorizeCleanup(db) {
  return db.prepare(`UPDATE gallery_business_idempotency_cleanup
    SET delete_authorized_at = ?,
        delete_authorized_owner_id = cleanup_owner_id,
        delete_authorized_generation = cleanup_generation,
        updated_at = ?,
        clock_floor_at = ?`)
    .run(authorizedAt, authorizedAt, authorizedAt)
}

function revokeCleanupAuthorization(db) {
  return db.prepare(`UPDATE gallery_business_idempotency_cleanup
    SET delete_authorized_at = NULL,
        delete_authorized_owner_id = NULL,
        delete_authorized_generation = NULL,
        updated_at = ?`)
    .run('2026-10-23T00:02:00.000Z')
}

test('0001 and 0002 load together without changing the legacy schema', () => {
  using db = database()
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all().map((row) => row.name)
  assert.ok(tables.includes('gallery_submissions'))
  assert.ok(tables.includes('gallery_photos'))
  assert.ok(tables.includes('gallery_business_idempotency'))
  assert.ok(tables.includes('gallery_business_idempotency_attempts'))
  assert.ok(tables.includes('gallery_business_idempotency_cleanup'))

  const photoColumns = db.prepare('PRAGMA table_info(gallery_photos)').all().map((row) => row.name)
  assert.ok(photoColumns.includes('upload_idempotency_key'))
  assert.ok(photoColumns.includes('original_object_key'))
  const indexes = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index'").all().map((row) => row.name)
  assert.ok(indexes.includes('idx_gallery_photos_submission'))
  assert.ok(indexes.includes('idx_gallery_business_idempotency_expiry'))
})

test('ledger accepts valid operation-specific rows and rejects invalid identities', () => {
  using db = database()
  seedSubmission(db)
  insertLedger(db)

  for (const overrides of [
    { operation: 'unknown' },
    { scopeId: 'submission:submission_123E4567-e89b-42d3-a456-426614174000' },
    { digest: 'g'.repeat(64) },
    { requestHash: 'B'.repeat(64) },
  ]) assert.throws(() => insertLedger(db, { ...overrides, digest: overrides.digest ?? 'c'.repeat(64) }), /constraint failed/i)
})

test('operation-specific nullability rejects finalize pending and dummy lease data is absent', () => {
  using db = database()
  seedSubmission(db)
  seedAudit(db)
  assert.throws(() => insertLedger(db, {
    operation: 'finalize-submission', status: 'PENDING', resourceId: submissionId,
  }), /constraint failed/i)
  assert.throws(() => insertLedger(db, {
    resourceId: 'photo_123e4567-e89b-42d3-a456-426614174001',
  }), /constraint failed/i)
  assert.throws(() => insertLedger(db, {
    status: 'RECOVERY', failureKind: null,
  }), /constraint failed/i)
  assert.throws(() => insertLedger(db, {
    operation: 'create-draft', scopeId: 'fan-create-v1', digest: 'c'.repeat(64),
    status: 'SUCCEEDED', resourceId: submissionId, mutationId: 'mutation_1234567890123456',
    auditId: 'audit_1234567890123456', completedAt: createdAt,
  }), /constraint failed/i)

  const ledgerColumns = db.prepare('PRAGMA table_info(gallery_business_idempotency)').all().map((row) => row.name)
  assert.equal(ledgerColumns.includes('lease_owner_id'), false)
  assert.equal(ledgerColumns.includes('lease_expires_at'), false)
  assert.equal(ledgerColumns.includes('reservation_id'), false)
})

test('valid create and direct-finalize foundations require explicit mutation and audit identity', () => {
  using db = database()
  seedSubmission(db)
  seedAudit(db)
  insertLedger(db, {
    operation: 'create-draft', scopeId: 'fan-create-v1', digest: 'c'.repeat(64),
    status: 'SUCCEEDED', resourceId: submissionId, mutationId: 'mutation_1234567890123456',
    auditId: 'audit_1234567890123456', tokenKeyVersion: 'preview.v1',
    tokenExpiresAt: '2026-10-24T00:00:00.000Z', completedAt: createdAt,
  })
  seedAudit(db, 'audit_2234567890123456')
  insertLedger(db, {
    operation: 'finalize-submission', digest: 'd'.repeat(64), status: 'SUCCEEDED',
    resourceId: submissionId, mutationId: 'mutation_2234567890123456',
    auditId: 'audit_2234567890123456', completedAt: createdAt,
  })
  assert.equal(db.prepare("SELECT count(*) AS count FROM gallery_business_idempotency WHERE status = 'SUCCEEDED'").get().count, 2)
})

test('attempt constraints enforce generation, scope, global IDs, keys, and immutable identity', () => {
  using db = database()
  seedSubmission(db)
  insertLedger(db)
  insertAttempt(db)
  assert.throws(() => insertAttempt(db, { generation: 0, attemptId: 'attempt_2234567890123456', key: 'originals/g0.jpg' }), /constraint failed/i)
  assert.throws(() => insertAttempt(db, { generation: 2, key: 'originals/g2.jpg' }), /unique constraint failed/i)
  assert.throws(() => insertAttempt(db, { generation: 2, attemptId: 'attempt_2234567890123456' }), /unique constraint failed/i)
  assert.throws(() => db.exec("UPDATE gallery_business_idempotency_attempts SET owner_id = 'owner_2234567890123456'"), /immutable upload attempt identity/)
  assert.throws(() => insertAttempt(db, {
    generation: 2, attemptId: 'attempt_2234567890123456', key: 'originals/g2.jpg',
    outcome: 'AMBIGUOUS', status: 'CLEANUP_ELIGIBLE',
  }), /constraint failed/i)
})

test('attempt foreign keys require an existing ledger and submission', () => {
  using db = database()
  assert.throws(() => insertAttempt(db), /foreign key constraint failed/i)
  seedSubmission(db)
  assert.throws(() => insertAttempt(db), /foreign key constraint failed/i)
})

test('cleanup authorization fields are grouped and bound to current owner and generation', () => {
  using db = database()
  seedSubmission(db)
  insertLedger(db)
  insertAttempt(db)
  assert.throws(() => insertCleanup(db, { authorizedAt: createdAt }), /constraint failed|must start as unauthorized/i)
  assert.throws(() => insertCleanup(db, {
    authorizedAt: createdAt, authorizedOwner: 'cleaner_2234567890123456', authorizedGeneration: 1,
  }), /constraint failed|must start as unauthorized/i)
  assert.throws(() => insertCleanup(db, {
    authorizedAt: createdAt, authorizedOwner: 'cleaner_1234567890123456', authorizedGeneration: 2,
  }), /constraint failed|must start as unauthorized/i)
  insertCleanup(db)
  authorizeCleanup(db)
  const authorized = db.prepare(`SELECT delete_authorized_owner_id, delete_authorized_generation
    FROM gallery_business_idempotency_cleanup`).get()
  assert.equal(authorized.delete_authorized_owner_id, 'cleaner_1234567890123456')
  assert.equal(authorized.delete_authorized_generation, 1)
  revokeCleanupAuthorization(db)
  assert.equal(db.prepare(`SELECT delete_authorized_at FROM gallery_business_idempotency_cleanup`).get().delete_authorized_at, null)
})

test('quarantine and terminal cleanup rows cannot retain delete authorization', () => {
  for (const status of ['QUARANTINED', 'COMPLETED']) {
    using db = database()
    seedSubmission(db)
    insertLedger(db)
    insertAttempt(db)
    assert.throws(() => insertCleanup(db, {
      status,
      leaseExpiresAt: status === 'COMPLETED' ? null : leaseAt,
      failureKind: status === 'QUARANTINED' ? 'R2_AMBIGUOUS' : null,
      completedAt: status === 'COMPLETED' ? createdAt : null,
      authorizedAt: createdAt,
      authorizedOwner: 'cleaner_1234567890123456',
      authorizedGeneration: 1,
    }), /constraint failed|must start as unauthorized|cleanup completion is not enabled/i)
  }
})

test('ledger, attempt, and cleanup terminal identities are immutable', () => {
  using db = database()
  seedSubmission(db)
  seedAudit(db)
  insertLedger(db, {
    operation: 'finalize-submission', status: 'SUCCEEDED', resourceId: submissionId,
    mutationId: 'mutation_1234567890123456', auditId: 'audit_1234567890123456', completedAt: createdAt,
  })
  assert.throws(() => db.exec("UPDATE gallery_business_idempotency SET updated_at = '2026-10-23T00:00:01.000Z'"), /terminal business idempotency row/)

  using upload = database()
  seedSubmission(upload)
  insertLedger(upload)
  insertAttempt(upload)
  insertCleanup(upload)
  assert.throws(() => upload.exec("UPDATE gallery_business_idempotency_cleanup SET exact_object_key = 'other-key'"), /immutable cleanup identity/)
  upload.exec(`UPDATE gallery_business_idempotency_cleanup
    SET cleanup_status = 'CANCELLED', lease_expires_at = NULL,
        completed_at = '2026-10-23T00:02:00.000Z',
        updated_at = '2026-10-23T00:02:00.000Z'`)
  assert.throws(() => upload.exec("UPDATE gallery_business_idempotency_cleanup SET updated_at = '2026-10-23T00:03:00.000Z'"), /terminal or recovery cleanup row/)

  using attempt = database()
  seedSubmission(attempt)
  insertLedger(attempt)
  insertAttempt(attempt, { outcome: 'AMBIGUOUS', status: 'QUARANTINED' })
  assert.throws(() => attempt.exec("UPDATE gallery_business_idempotency_attempts SET updated_at = '2026-10-23T00:00:01.000Z'"), /terminal upload attempt/)
})

test('new tables contain no raw key, upload token, or secret columns', () => {
  using db = database()
  for (const table of [
    'gallery_business_idempotency',
    'gallery_business_idempotency_attempts',
    'gallery_business_idempotency_cleanup',
  ]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name)
    assert.equal(columns.includes('idempotency_key'), false)
    assert.equal(columns.includes('upload_token'), false)
    assert.equal(columns.includes('secret'), false)
  }
})

const invalidCanonicalTimestamps = [
  '2026-02-30T00:00:00.000Z',
  '2026-10-23T24:00:00.000Z',
  '2026-13-01T00:00:00.000Z',
  '2026-00-01T00:00:00.000Z',
  '2026-04-31T00:00:00.000Z',
  '2025-02-29T00:00:00.000Z',
  '2026-10-23T23:60:00.000Z',
  '2026-10-23T23:59:60.000Z',
  '2026-10-23T12:00:00Z',
  '2026-10-23T12:00:00.0Z',
  '2026-10-23T12:00:00.000+09:00',
  '2026-10-23T12:00:00.000z',
  '2026-10-23T12:00:00.000Z ',
]

const validCanonicalTimestamps = [
  '2024-02-29T00:00:00.000Z',
  '2026-10-23T23:59:59.999Z',
  '2026-01-01T00:00:00.000Z',
]

test('ledger timestamp columns require canonical millisecond UTC values', () => {
  for (const timestamp of invalidCanonicalTimestamps) {
    for (const field of ['createdAt', 'updatedAt', 'expiresAt', 'clockFloorAt']) {
      using db = database()
      seedSubmission(db)
      assert.throws(
        () => insertLedger(db, { [field]: timestamp }),
        /constraint failed/i,
        `ledger ${field} must reject ${JSON.stringify(timestamp)}`,
      )
    }
  }

  for (const timestamp of validCanonicalTimestamps) {
    using db = database()
    seedSubmission(db)
    db.prepare(`INSERT INTO gallery_business_idempotency (
      operation, scope_id, idempotency_key_digest, request_hash, status,
      created_at, updated_at, expires_at, clock_floor_at
    ) VALUES ('upload-photo', ?, ?, ?, 'PENDING', ?, ?, '2027-01-01T00:00:00.000Z', ?)`)
      .run(scopeId, digest, requestHash, timestamp, timestamp, timestamp)
  }

  using nullable = database()
  seedSubmission(nullable)
  seedAudit(nullable)
  for (const column of ['completed_at', 'token_expires_at']) {
    assert.throws(() => nullable.prepare(`INSERT INTO gallery_business_idempotency (
      operation, scope_id, idempotency_key_digest, request_hash, status, resource_id,
      mutation_id, audit_id, token_key_version, token_expires_at,
      created_at, updated_at, completed_at, expires_at, clock_floor_at
    ) VALUES ('create-draft', 'fan-create-v1', ?, ?, 'SUCCEEDED', ?,
      'mutation_1234567890123456', 'audit_1234567890123456', 'preview.v1', ?,
      ?, ?, ?, ?, ?)`)
      .run('c'.repeat(64), requestHash, submissionId,
        column === 'token_expires_at' ? invalidCanonicalTimestamps[0] : '2026-10-24T00:00:00.000Z',
        createdAt, createdAt,
        column === 'completed_at' ? invalidCanonicalTimestamps[0] : createdAt,
        expiresAt, createdAt), /constraint failed/i)
  }
})

test('attempt timestamps reject non-canonical INSERT and UPDATE values', () => {
  for (const timestamp of invalidCanonicalTimestamps) {
    for (const invalidField of ['lease', 'created-and-updated']) {
      using db = database()
      seedSubmission(db)
      insertLedger(db)
      assert.throws(() => db.prepare(`INSERT INTO gallery_business_idempotency_attempts (
        operation, scope_id, idempotency_key_digest, generation, attempt_id, submission_id,
        owner_id, lease_expires_at, exact_object_key, put_outcome, attempt_status,
        created_at, updated_at
      ) VALUES ('upload-photo', ?, ?, 1, 'attempt_1234567890123456', ?,
        'owner_1234567890123456', ?, 'originals/g1.jpg', 'FAILED', 'CLEANUP_ELIGIBLE', ?, ?)`)
        .run(scopeId, digest, submissionId,
          invalidField === 'lease' ? timestamp : leaseAt,
          invalidField === 'created-and-updated' ? timestamp : createdAt,
          invalidField === 'created-and-updated' ? timestamp : createdAt), /constraint failed/i)
    }
  }

  for (const timestamp of validCanonicalTimestamps) {
    using db = database()
    seedSubmission(db)
    insertLedger(db)
    db.prepare(`INSERT INTO gallery_business_idempotency_attempts (
      operation, scope_id, idempotency_key_digest, generation, attempt_id, submission_id,
      owner_id, lease_expires_at, exact_object_key, put_outcome, attempt_status,
      created_at, updated_at
    ) VALUES ('upload-photo', ?, ?, 1, 'attempt_1234567890123456', ?,
      'owner_1234567890123456', '2027-01-01T00:00:00.000Z', 'originals/g1.jpg',
      'FAILED', 'CLEANUP_ELIGIBLE', ?, ?)`)
      .run(scopeId, digest, submissionId, timestamp, timestamp)
  }

  using update = database()
  seedSubmission(update)
  insertLedger(update)
  insertAttempt(update)
  assert.throws(() => update.prepare(
    'UPDATE gallery_business_idempotency_attempts SET updated_at = ?',
  ).run(invalidCanonicalTimestamps[0]), /constraint failed/i)
})

test('cleanup timestamps reject non-canonical INSERT and UPDATE values', () => {
  for (const timestamp of invalidCanonicalTimestamps) {
    using db = database()
    seedSubmission(db)
    insertLedger(db)
    insertAttempt(db)
    assert.throws(() => db.prepare(`INSERT INTO gallery_business_idempotency_cleanup (
      operation, scope_id, idempotency_key_digest, attempt_generation, exact_object_key,
      cleanup_status, cleanup_owner_id, cleanup_generation, lease_expires_at,
      created_at, updated_at, clock_floor_at
    ) VALUES ('upload-photo', ?, ?, 1, 'originals/submission/photo/g1/source.jpg',
      'CLAIMED', 'cleaner_1234567890123456', 1, ?, ?, ?, ?)`)
      .run(scopeId, digest, leaseAt, timestamp, timestamp, timestamp), /constraint failed/i)
  }

  for (const timestamp of validCanonicalTimestamps) {
    using db = database()
    seedSubmission(db)
    insertLedger(db)
    insertAttempt(db)
    db.prepare(`INSERT INTO gallery_business_idempotency_cleanup (
      operation, scope_id, idempotency_key_digest, attempt_generation, exact_object_key,
      cleanup_status, cleanup_owner_id, cleanup_generation, lease_expires_at,
      created_at, updated_at, clock_floor_at
    ) VALUES ('upload-photo', ?, ?, 1, 'originals/submission/photo/g1/source.jpg',
      'CLAIMED', 'cleaner_1234567890123456', 1, '2027-01-01T00:00:00.000Z', ?, ?, ?)`)
      .run(scopeId, digest, timestamp, timestamp, timestamp)
  }

  using update = database()
  seedSubmission(update)
  insertLedger(update)
  insertAttempt(update)
  insertCleanup(update)
  for (const column of ['updated_at', 'lease_expires_at', 'clock_floor_at']) {
    assert.throws(() => update.prepare(
      `UPDATE gallery_business_idempotency_cleanup SET ${column} = ?`,
    ).run(invalidCanonicalTimestamps[2]), /constraint failed|clock cannot move backwards|takeover requires trusted persistent fencing/i)
  }

  assert.throws(() => update.prepare(`UPDATE gallery_business_idempotency_cleanup
    SET delete_authorized_at = ?,
        delete_authorized_owner_id = cleanup_owner_id,
        delete_authorized_generation = cleanup_generation,
        updated_at = ?, clock_floor_at = ?`)
    .run('2026-10-23T00:01:60.000Z', '2026-10-23T00:01:60.000Z',
      '2026-10-23T00:01:60.000Z'), /constraint failed/i)

  using completed = database()
  seedSubmission(completed)
  insertLedger(completed)
  insertAttempt(completed)
  insertCleanup(completed)
  authorizeCleanup(completed)
  // Controlled in-memory fixture: expose the timestamp CHECK without adding
  // any completion bypass to the production migration.
  completed.exec('DROP TRIGGER gallery_business_cleanup_completion_disabled_update')
  assert.throws(() => completed.prepare(`UPDATE gallery_business_idempotency_cleanup
    SET cleanup_status = 'COMPLETED', lease_expires_at = NULL,
        delete_authorized_at = NULL, delete_authorized_owner_id = NULL,
        delete_authorized_generation = NULL, completed_at = ?,
        updated_at = '2026-10-23T00:02:00.000Z'`)
    .run(invalidCanonicalTimestamps[0]), /constraint failed/i)
})

test('cleanup quarantine and recovery transitions are fail-closed and irreversible', () => {
  using quarantined = database()
  seedSubmission(quarantined)
  insertLedger(quarantined)
  insertAttempt(quarantined)
  insertCleanup(quarantined)
  authorizeCleanup(quarantined)
  quarantined.exec(`UPDATE gallery_business_idempotency_cleanup
    SET cleanup_status = 'QUARANTINED', failure_kind = 'R2_AMBIGUOUS',
        delete_authorized_at = NULL, delete_authorized_owner_id = NULL,
        delete_authorized_generation = NULL,
        updated_at = '2026-10-23T00:02:00.000Z'`)
  const row = quarantined.prepare(`SELECT cleanup_status, delete_authorized_at
    FROM gallery_business_idempotency_cleanup`).get()
  assert.equal(row.cleanup_status, 'QUARANTINED')
  assert.equal(row.delete_authorized_at, null)
  assert.throws(() => quarantined.exec(`UPDATE gallery_business_idempotency_cleanup
    SET cleanup_status = 'CLAIMED', failure_kind = NULL`), /terminal or recovery cleanup row/)
  assert.throws(() => quarantined.exec(`UPDATE gallery_business_idempotency_cleanup
    SET cleanup_status = 'COMPLETED', failure_kind = NULL,
        lease_expires_at = NULL, completed_at = '2026-10-23T00:03:00.000Z'`),
  /terminal or recovery cleanup row/)
  assert.throws(() => quarantined.exec(`UPDATE gallery_business_idempotency_cleanup
    SET cleanup_status = 'RECOVERY'`), /terminal or recovery cleanup row/)
  assert.throws(() => quarantined.exec(`UPDATE gallery_business_idempotency_cleanup
    SET delete_authorized_at = '2026-10-23T00:03:00.000Z',
        delete_authorized_owner_id = cleanup_owner_id,
        delete_authorized_generation = cleanup_generation`), /terminal or recovery cleanup row/)

  using recovery = database()
  seedSubmission(recovery)
  insertLedger(recovery)
  insertAttempt(recovery)
  insertCleanup(recovery)
  recovery.exec(`UPDATE gallery_business_idempotency_cleanup
    SET cleanup_status = 'RECOVERY', failure_kind = 'D1_AMBIGUOUS',
        updated_at = '2026-10-23T00:01:00.000Z'`)
  assert.throws(() => recovery.exec(`UPDATE gallery_business_idempotency_cleanup
    SET cleanup_status = 'CLAIMED', failure_kind = NULL`), /terminal or recovery cleanup row/)
})

test('cleanup completion is disabled regardless of authorization and terminal states cannot revive', () => {
  using completed = database()
  seedSubmission(completed)
  insertLedger(completed)
  insertAttempt(completed)
  insertCleanup(completed)
  assert.throws(() => completed.exec(`UPDATE gallery_business_idempotency_cleanup
    SET cleanup_status = 'COMPLETED', lease_expires_at = NULL,
        completed_at = '2026-10-23T00:01:00.000Z',
        updated_at = '2026-10-23T00:01:00.000Z'`), /cleanup completion is not enabled/)
  authorizeCleanup(completed)
  assert.throws(() => completed.exec(`UPDATE gallery_business_idempotency_cleanup
    SET cleanup_status = 'COMPLETED', lease_expires_at = NULL,
        delete_authorized_at = NULL, delete_authorized_owner_id = NULL,
        delete_authorized_generation = NULL,
        completed_at = '2026-10-23T00:02:00.000Z',
        updated_at = '2026-10-23T00:02:00.000Z'`), /cleanup completion is not enabled/)

  using cancelled = database()
  seedSubmission(cancelled)
  insertLedger(cancelled)
  insertAttempt(cancelled)
  insertCleanup(cancelled)
  cancelled.exec(`UPDATE gallery_business_idempotency_cleanup
    SET cleanup_status = 'CANCELLED', lease_expires_at = NULL,
        completed_at = '2026-10-23T00:01:00.000Z',
        updated_at = '2026-10-23T00:01:00.000Z'`)
  assert.throws(() => cancelled.exec(`UPDATE gallery_business_idempotency_cleanup
    SET cleanup_status = 'CLAIMED', completed_at = NULL, lease_expires_at = '${leaseAt}'`),
  /terminal or recovery cleanup row/)
})

test('cleanup deletion is disabled for every lifecycle state and prevents recreate', () => {
  for (const status of ['CLAIMED', 'QUARANTINED', 'RECOVERY', 'CANCELLED']) {
    using db = database()
    seedSubmission(db)
    insertLedger(db)
    insertAttempt(db)
    insertCleanup(db)
    if (status === 'QUARANTINED' || status === 'RECOVERY') {
      db.exec(`UPDATE gallery_business_idempotency_cleanup
        SET cleanup_status = '${status}', failure_kind = 'R2_AMBIGUOUS',
            updated_at = '2026-10-23T00:01:00.000Z'`)
    } else if (status === 'CANCELLED') {
      db.exec(`UPDATE gallery_business_idempotency_cleanup
        SET cleanup_status = 'CANCELLED', lease_expires_at = NULL,
            completed_at = '2026-10-23T00:01:00.000Z',
            updated_at = '2026-10-23T00:01:00.000Z'`)
    }
    assert.throws(() => db.exec('DELETE FROM gallery_business_idempotency_cleanup'),
      /cleanup deletion is not enabled/)
    assert.equal(db.prepare('SELECT cleanup_status FROM gallery_business_idempotency_cleanup').get().cleanup_status, status)
    assert.throws(() => insertCleanup(db, { ownerId: 'cleaner_2234567890123456' }),
      /unique constraint failed/i)
  }

  using completed = database()
  seedSubmission(completed)
  insertLedger(completed)
  insertAttempt(completed)
  insertCleanup(completed)
  authorizeCleanup(completed)
  // Controlled in-memory fixture used only to create an otherwise unreachable
  // terminal row and test the unconditional DELETE trigger.
  completed.exec('DROP TRIGGER gallery_business_cleanup_completion_disabled_update')
  completed.exec(`UPDATE gallery_business_idempotency_cleanup
    SET cleanup_status = 'COMPLETED', lease_expires_at = NULL,
        delete_authorized_at = NULL, delete_authorized_owner_id = NULL,
        delete_authorized_generation = NULL,
        completed_at = '2026-10-23T00:02:00.000Z',
        updated_at = '2026-10-23T00:02:00.000Z'`)
  assert.throws(() => completed.exec('DELETE FROM gallery_business_idempotency_cleanup'),
    /cleanup deletion is not enabled/)
})

test('cleanup completion remains disabled across lease and caller clock variations', () => {
  using db = database()
  seedSubmission(db)
  insertLedger(db)
  insertAttempt(db)
  insertCleanup(db)
  authorizeCleanup(db)

  for (const values of [
    { completed: '2026-10-23T00:02:00.000Z', updated: '2026-10-23T00:02:00.000Z', floor: authorizedAt },
    { completed: '2026-10-23T00:02:00.000Z', updated: '2026-10-23T00:02:00.000Z', floor: '2026-10-23T00:02:00.000Z' },
    { completed: '2026-10-23T00:10:00.000Z', updated: '2026-10-23T00:10:00.000Z', floor: '2026-10-23T00:10:00.000Z' },
  ]) {
    assert.throws(() => db.prepare(`UPDATE gallery_business_idempotency_cleanup
      SET cleanup_status = 'COMPLETED', lease_expires_at = NULL,
          delete_authorized_at = NULL, delete_authorized_owner_id = NULL,
          delete_authorized_generation = NULL,
          completed_at = ?, updated_at = ?, clock_floor_at = ?`).run(
      values.completed, values.updated, values.floor,
    ), /cleanup completion is not enabled/)
  }

  using direct = database()
  seedSubmission(direct)
  insertLedger(direct)
  insertAttempt(direct)
  assert.throws(() => insertCleanup(direct, {
    status: 'COMPLETED', leaseExpiresAt: null, completedAt: authorizedAt,
  }), /cleanup completion is not enabled/)
})

test('cleanup takeover is disabled until a trusted persistent time source is implemented', () => {
  using db = database()
  seedSubmission(db)
  insertLedger(db)
  insertAttempt(db)
  insertCleanup(db)

  for (const sql of [
    "UPDATE gallery_business_idempotency_cleanup SET cleanup_generation = 99",
    "UPDATE gallery_business_idempotency_cleanup SET cleanup_owner_id = 'cleaner_2234567890123456'",
    "UPDATE gallery_business_idempotency_cleanup SET cleanup_generation = 2",
    `UPDATE gallery_business_idempotency_cleanup
      SET cleanup_owner_id = 'cleaner_2234567890123456', cleanup_generation = 2,
          lease_expires_at = '2026-10-23T00:10:00.000Z'`,
  ]) assert.throws(() => db.exec(sql), /takeover requires trusted persistent fencing/)

  authorizeCleanup(db)
  assert.throws(() => db.exec(`UPDATE gallery_business_idempotency_cleanup
    SET cleanup_owner_id = 'cleaner_2234567890123456', cleanup_generation = 2,
        lease_expires_at = '2026-10-23T00:10:00.000Z'`),
  /takeover requires trusted persistent fencing/)

  revokeCleanupAuthorization(db)
  assert.throws(() => db.exec(`UPDATE gallery_business_idempotency_cleanup
    SET delete_authorized_at = '${authorizedAt}',
        delete_authorized_owner_id = cleanup_owner_id,
        delete_authorized_generation = cleanup_generation,
        updated_at = '2026-10-23T00:03:00.000Z'`),
  /invalid cleanup delete authorization transition/)
})

test('cleanup rows cannot bypass initial claim and authorization transitions', () => {
  for (const overrides of [
    { status: 'RECOVERY', failureKind: 'D1_AMBIGUOUS' },
    { status: 'QUARANTINED', failureKind: 'R2_AMBIGUOUS' },
    { status: 'CANCELLED', leaseExpiresAt: null, completedAt: authorizedAt },
    { generation: 2 },
    { authorizedAt, authorizedOwner: 'cleaner_1234567890123456', authorizedGeneration: 1 },
  ]) {
    using db = database()
    seedSubmission(db)
    insertLedger(db)
    insertAttempt(db)
    assert.throws(() => insertCleanup(db, overrides), /must start as unauthorized generation-one claim/)
  }
})

test('business idempotency ledgers cannot be deleted or recreated across lifecycle states', () => {
  const cases = [
    { status: 'PENDING' },
    { status: 'RECOVERY', failureKind: 'LEASE_EXPIRED' },
    { status: 'QUARANTINED', failureKind: 'R2_AMBIGUOUS' },
  ]
  for (const overrides of cases) {
    using db = database()
    seedSubmission(db)
    insertLedger(db, overrides)
    assert.throws(() => db.exec('DELETE FROM gallery_business_idempotency'),
      /business idempotency ledger deletion is not enabled/)
    const row = db.prepare(`SELECT status, request_hash
      FROM gallery_business_idempotency`).get()
    assert.equal(row.status, overrides.status)
    assert.equal(row.request_hash, requestHash)
    assert.throws(() => insertLedger(db, { requestHash: 'c'.repeat(64) }),
      /unique constraint failed/i)
  }

  using succeeded = database()
  seedSubmission(succeeded)
  seedAudit(succeeded)
  insertLedger(succeeded, {
    operation: 'create-draft', scopeId: 'fan-create-v1', digest: 'c'.repeat(64),
    status: 'SUCCEEDED', resourceId: submissionId,
    mutationId: 'mutation_1234567890123456', auditId: 'audit_1234567890123456',
    tokenKeyVersion: 'preview.v1', tokenExpiresAt: '2026-10-24T00:00:00.000Z',
    completedAt: createdAt,
  })
  assert.throws(() => succeeded.exec('DELETE FROM gallery_business_idempotency'),
    /business idempotency ledger deletion is not enabled/)
  assert.equal(succeeded.prepare('SELECT count(*) AS count FROM gallery_business_idempotency').get().count, 1)
})

test('upload attempts cannot be deleted, recreated, or release historical object keys', () => {
  const cases = [
    { status: 'CLAIMED', outcome: 'NONE' },
    { status: 'QUARANTINED', outcome: 'AMBIGUOUS' },
    { status: 'WINNER', outcome: 'STORED' },
    { status: 'CLEANUP_ELIGIBLE', outcome: 'FAILED' },
    { status: 'CLEANED', outcome: 'FAILED' },
  ]
  for (const value of cases) {
    using db = database()
    seedSubmission(db)
    insertLedger(db)
    insertAttempt(db, value)
    assert.throws(() => db.exec('DELETE FROM gallery_business_idempotency_attempts'),
      /upload attempt deletion is not enabled/)
    const row = db.prepare(`SELECT attempt_id, owner_id, exact_object_key
      FROM gallery_business_idempotency_attempts`).get()
    assert.equal(row.attempt_id, 'attempt_1234567890123456')
    assert.equal(row.owner_id, 'owner_1234567890123456')
    assert.equal(row.exact_object_key, 'originals/submission/photo/g1/source.jpg')
    assert.throws(() => insertAttempt(db, {
      generation: 2, attemptId: 'attempt_2234567890123456',
      ownerId: 'owner_2234567890123456', key: row.exact_object_key,
      status: 'CLEANUP_ELIGIBLE', outcome: 'FAILED',
    }), /unique constraint failed/i)
  }
})

test('parent deletes cannot cascade away ledger, attempt, or cleanup history', () => {
  using ledgerOnly = database()
  seedSubmission(ledgerOnly)
  insertLedger(ledgerOnly)
  assert.equal(ledgerOnly.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
  ledgerOnly.exec('DELETE FROM gallery_submissions')
  assert.equal(ledgerOnly.prepare('SELECT count(*) AS count FROM gallery_business_idempotency').get().count, 1)

  using attempt = database()
  seedSubmission(attempt)
  insertLedger(attempt)
  insertAttempt(attempt)
  assert.throws(() => attempt.exec('DELETE FROM gallery_submissions'), /foreign key constraint failed/i)
  assert.equal(attempt.prepare('SELECT count(*) AS count FROM gallery_submissions').get().count, 1)
  assert.throws(() => attempt.exec('DELETE FROM gallery_business_idempotency'),
    /business idempotency ledger deletion is not enabled/)
  assert.equal(attempt.prepare('SELECT count(*) AS count FROM gallery_business_idempotency_attempts').get().count, 1)

  using cleanup = database()
  seedSubmission(cleanup)
  insertLedger(cleanup)
  insertAttempt(cleanup)
  insertCleanup(cleanup)
  assert.throws(() => cleanup.exec('DELETE FROM gallery_business_idempotency_attempts'),
    /upload attempt deletion is not enabled/)
  assert.throws(() => cleanup.exec('DELETE FROM gallery_business_idempotency_cleanup'),
    /cleanup deletion is not enabled/)
  assert.equal(cleanup.prepare('SELECT count(*) AS count FROM gallery_business_idempotency_cleanup').get().count, 1)
})
