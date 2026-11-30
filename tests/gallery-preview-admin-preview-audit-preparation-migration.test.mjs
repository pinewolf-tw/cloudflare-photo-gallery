import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import { GALLERY_ADMIN_PREVIEW_CLAIM_SQL } from '../gallery-preview/functions/_lib/galleryAdminPreviewClaimService.ts'
import { GALLERY_ADMIN_PREVIEW_FAILED_SQL } from '../gallery-preview/functions/_lib/galleryAdminPreviewFailedService.ts'
import { GALLERY_ADMIN_PREVIEW_INITIALIZE_SQL } from '../gallery-preview/functions/_lib/galleryAdminPreviewInitializeService.ts'
import { GALLERY_ADMIN_PREVIEW_READY_SQL } from '../gallery-preview/functions/_lib/galleryAdminPreviewReadyMutationRepository.ts'
import { GALLERY_ADMIN_PREVIEW_RETIRE_SQL } from '../gallery-preview/functions/_lib/galleryAdminPreviewRetireService.ts'

const migrationNames = [
  '0001_gallery.sql',
  '0002_gallery_business_idempotency.sql',
  '0003_gallery_admin_preview_derivatives.sql',
  '0004_gallery_admin_preview_claimed_source.sql',
  '0005_gallery_admin_preview_audit_preparation.sql',
]
const migrations = migrationNames.map((name) => readFileSync(
  new URL(`../migrations/gallery/${name}`, import.meta.url), 'utf8',
))

const SUBMISSION_ID = 'submission_523e4567-e89b-42d3-a456-426614174000'
const PHOTO_ID = 'photo_523e4567-e89b-42d3-a456-426614174001'
const OTHER_PHOTO_ID = 'photo_523e4567-e89b-42d3-a456-426614174002'
const ATTEMPT_ID = 'attempt_523e4567-e89b-42d3-a456-426614174003'
const OTHER_ATTEMPT_ID = 'attempt_523e4567-e89b-42d3-a456-426614174004'
const EVENT_ID = 'audit_523e4567-e89b-42d3-a456-426614174005'
const OTHER_EVENT_ID = 'audit_523e4567-e89b-42d3-a456-426614174006'
const MUTATION_ID = 'mutation_523e4567-e89b-42d3-a456-426614174007'
const OTHER_MUTATION_ID = 'mutation_523e4567-e89b-42d3-a456-426614174008'
const REQUEST_ID = 'request_523e4567-e89b-42d3-a456-426614174009'
const CREATED_AT = '2026-10-26T01:00:00.000Z'
const CLAIMED_AT = '2026-10-26T01:01:00.000Z'
const COMPLETED_AT = '2026-10-26T01:02:00.000Z'
const RETIRED_AT = '2026-10-26T01:03:00.000Z'
const SHA = 'a'.repeat(64)

function exactKey(photoId = PHOTO_ID, attemptId = ATTEMPT_ID) {
  return `admin-preview/${photoId}/v2/${attemptId}/preview.webp`
}

function databaseThrough(version = 5) {
  const database = new DatabaseSync(':memory:')
  database.exec('PRAGMA foreign_keys = ON')
  for (let index = 0; index < version; index += 1) database.exec(migrations[index])
  return database
}

function seedPhoto(database, photoId = PHOTO_ID) {
  database.prepare(`INSERT OR IGNORE INTO gallery_submissions (
    id, source, status, upload_token_hash, upload_token_expires_at,
    upload_token_consumed_at, draft_expires_at, expected_photo_count,
    uploaded_photo_count, uploaded_total_bytes, revision, created_at, finalized_at
  ) VALUES (?, 'fan', 'pending', ?, ?, ?, ?, 2, 2, 2, 1, ?, ?)`)
    .run(SUBMISSION_ID, 'b'.repeat(64), RETIRED_AT, CREATED_AT, RETIRED_AT, CREATED_AT, CREATED_AT)
  database.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, original_object_key, original_sha256, original_mime_type,
    original_bytes, created_at, updated_at
  ) VALUES (?, ?, 'pending', ?, ?, '2026-10-26', 'Photographer', ?, ?, 'image/jpeg', 1, ?, ?)`)
    .run(photoId, SUBMISSION_ID, photoId === PHOTO_ID ? 0 : 1, `upload-${photoId}`,
      `originals/${photoId}.jpg`, SHA, CREATED_AT, CREATED_AT)
}

function oldInitialize(database, photoId = PHOTO_ID) {
  return database.prepare(GALLERY_ADMIN_PREVIEW_INITIALIZE_SQL)
    .run(CREATED_AT, CREATED_AT, photoId, photoId)
}

function oldClaim(database, photoId = PHOTO_ID, attemptId = ATTEMPT_ID) {
  return database.prepare(GALLERY_ADMIN_PREVIEW_CLAIM_SQL).run(
    attemptId, exactKey(photoId, attemptId), SHA, CLAIMED_AT,
    photoId, CREATED_AT, CLAIMED_AT, SHA,
  )
}

function oldFailed(database) {
  return database.prepare(GALLERY_ADMIN_PREVIEW_FAILED_SQL).run(
    'PROCESSING_FAILED', COMPLETED_AT, PHOTO_ID, CREATED_AT,
    COMPLETED_AT, ATTEMPT_ID, exactKey(), CLAIMED_AT,
  )
}

function oldReady(database) {
  return database.prepare(GALLERY_ADMIN_PREVIEW_READY_SQL).run(
    SHA, 100, 100, 100, COMPLETED_AT, COMPLETED_AT, PHOTO_ID,
    CREATED_AT, COMPLETED_AT, ATTEMPT_ID, exactKey(), SHA, CLAIMED_AT,
  )
}

function oldRetire(database, photoId = PHOTO_ID, updatedAt = RETIRED_AT) {
  const current = database.prepare(
    'SELECT * FROM gallery_admin_preview_derivatives WHERE photo_id = ?',
  ).get(photoId)
  const history = database.prepare(
    'SELECT * FROM gallery_admin_preview_attempts WHERE photo_id = ?',
  ).get(photoId)
  return database.prepare(GALLERY_ADMIN_PREVIEW_RETIRE_SQL).run(
    updatedAt, photoId, current.status, current.version, current.revision,
    current.created_at, current.updated_at, current.attempt_id, current.object_key,
    current.claimed_source_sha256, current.source_sha256, current.mime_type,
    current.byte_length, current.width, current.height, current.error_code,
    current.completed_at, current.status, current.status, history?.version ?? null,
    history?.attempt_id ?? null, history?.exact_object_key ?? null,
    history?.attempt_status ?? null, history?.claimed_source_sha256 ?? null,
    history?.source_sha256 ?? null, history?.put_outcome ?? null,
    history?.created_at ?? null, history?.updated_at ?? null,
    history?.completed_at ?? null,
  )
}

function auditCount(database) {
  return database.prepare(
    "SELECT count(*) AS count FROM gallery_audit_log WHERE action LIKE 'preview.%'",
  ).get().count
}

function current(database, photoId = PHOTO_ID) {
  return database.prepare(
    'SELECT * FROM gallery_admin_preview_derivatives WHERE photo_id = ?',
  ).get(photoId)
}

function history(database, photoId = PHOTO_ID) {
  return database.prepare(
    'SELECT * FROM gallery_admin_preview_attempts WHERE photo_id = ?',
  ).get(photoId)
}

// Test-only synthetic SQL models the future audited mutation shape. It is not production Service SQL.
function auditedClaim(database, overrides = {}) {
  const values = {
    eventId: EVENT_ID,
    actorType: 'system',
    actorId: null,
    requestId: REQUEST_ID,
    action: 'preview.processing_claimed',
    mutationId: MUTATION_ID,
    photoId: PHOTO_ID,
    attemptId: ATTEMPT_ID,
    sha: SHA,
    ...overrides,
  }
  return database.prepare(`UPDATE gallery_admin_preview_derivatives
    SET status = 'PROCESSING', version = 2, attempt_id = ?, object_key = ?,
        claimed_source_sha256 = ?, revision = revision + 1, updated_at = ?,
        last_audit_event_id = ?, last_actor_type = ?, last_actor_id = ?,
        last_request_id = ?, last_audit_action = ?, last_mutation_id = ?
    WHERE photo_id = ? AND status = 'PENDING' AND version = 1 AND revision = 0`)
    .run(values.attemptId, exactKey(values.photoId, values.attemptId), values.sha, CLAIMED_AT,
      values.eventId, values.actorType, values.actorId, values.requestId, values.action,
      values.mutationId, values.photoId)
}

function pendingFixture() {
  const database = databaseThrough()
  seedPhoto(database)
  oldInitialize(database)
  return database
}

test('fresh database applies the real 0001 through 0005 migrations', (context) => {
  const database = databaseThrough(); context.after(() => database.close())
  const columns = database.prepare(
    "SELECT name FROM pragma_table_info('gallery_admin_preview_derivatives')",
  ).all().map((row) => row.name)
  for (const name of ['last_audit_event_id', 'last_actor_type', 'last_actor_id',
    'last_request_id', 'last_audit_action', 'last_mutation_id']) assert.ok(columns.includes(name))
  assert.equal(database.prepare(`SELECT count(*) AS count FROM sqlite_master
    WHERE type = 'trigger' AND name LIKE 'gallery_admin_preview_audit_%'`).get().count, 4)
})

test('legacy Current rows are preserved without fabricated audit identity', (context) => {
  const database = databaseThrough(4); context.after(() => database.close())
  seedPhoto(database); oldInitialize(database); database.exec(migrations[4])
  assert.equal(current(database).status, 'PENDING')
  assert.equal(current(database).last_audit_event_id, null)
  assert.equal(auditCount(database), 0)
})

test('legacy History rows are preserved without fabricated audit records', (context) => {
  const database = databaseThrough(4); context.after(() => database.close())
  seedPhoto(database); oldInitialize(database); oldClaim(database); database.exec(migrations[4])
  assert.equal(history(database).attempt_status, 'PROCESSING')
  assert.equal(current(database).last_mutation_id, null)
  assert.equal(auditCount(database), 0)
})

test('production Initialize SQL remains compatible and creates no audit', (context) => {
  const database = databaseThrough(); context.after(() => database.close()); seedPhoto(database)
  assert.equal(oldInitialize(database).changes, 1)
  assert.equal(current(database).last_audit_event_id, null)
  assert.equal(auditCount(database), 0)
})

test('production Claim SQL remains compatible and creates no audit', (context) => {
  const database = pendingFixture(); context.after(() => database.close())
  assert.equal(oldClaim(database).changes, 1)
  assert.equal(history(database).attempt_status, 'PROCESSING')
  assert.equal(auditCount(database), 0)
})

test('production FAILED SQL remains compatible and creates no audit', (context) => {
  const database = pendingFixture(); context.after(() => database.close()); oldClaim(database)
  assert.equal(oldFailed(database).changes, 1)
  assert.equal(history(database).attempt_status, 'FAILED')
  assert.equal(auditCount(database), 0)
})

test('production RETIRE SQL remains compatible and creates no audit', (context) => {
  const database = pendingFixture(); context.after(() => database.close())
  assert.equal(oldRetire(database).changes, 1)
  assert.equal(current(database).status, 'RETIRED')
  assert.equal(auditCount(database), 0)
})

test('production READY SQL remains compatible and creates no audit', (context) => {
  const database = pendingFixture(); context.after(() => database.close()); oldClaim(database)
  assert.equal(oldReady(database).changes, 1)
  assert.equal(history(database).attempt_status, 'READY')
  assert.equal(auditCount(database), 0)
})

test('complete synthetic fencing atomically records the exact transition audit', (context) => {
  const database = pendingFixture(); context.after(() => database.close())
  assert.equal(auditedClaim(database).changes, 1)
  const audit = database.prepare(
    "SELECT * FROM gallery_audit_log WHERE action = 'preview.processing_claimed'",
  ).get()
  assert.equal(audit.id, EVENT_ID)
  assert.equal(audit.idempotency_key, MUTATION_ID)
  assert.equal(audit.created_at, CLAIMED_AT)
  assert.equal(JSON.parse(audit.details_json).attemptId, ATTEMPT_ID)
})

test('partial fencing aborts and rolls back Current History and Audit', (context) => {
  const database = pendingFixture(); context.after(() => database.close())
  assert.throws(() => database.prepare(`UPDATE gallery_admin_preview_derivatives
    SET status = 'PROCESSING', version = 2, attempt_id = ?, object_key = ?,
        claimed_source_sha256 = ?, revision = 1, updated_at = ?, last_audit_event_id = ?
    WHERE photo_id = ?`).run(ATTEMPT_ID, exactKey(), SHA, CLAIMED_AT, EVENT_ID, PHOTO_ID),
  /invalid admin preview audit fencing/u)
  assert.equal(current(database).status, 'PENDING'); assert.equal(history(database), undefined)
  assert.equal(auditCount(database), 0)
})

test('invalid actor or action aborts without partial state', (context) => {
  for (const overrides of [
    { actorType: 'admin', actorId: 'admin@example.com' },
    { action: 'preview.ready' },
    { actorType: 'admin', actorId: 'not-an-email' },
  ]) {
    const database = pendingFixture(); context.after(() => database.close())
    assert.throws(() => auditedClaim(database, overrides), /invalid admin preview audit fencing/u)
    assert.equal(current(database).status, 'PENDING'); assert.equal(auditCount(database), 0)
  }
})

test('invalid transition aborts without audit regardless of trigger order', (context) => {
  const database = pendingFixture(); context.after(() => database.close())
  assert.throws(() => database.prepare(`UPDATE gallery_admin_preview_derivatives
    SET status = 'READY', revision = 1, updated_at = ?, last_audit_event_id = ?,
        last_actor_type = 'system', last_request_id = ?, last_audit_action = 'preview.ready',
        last_mutation_id = ? WHERE photo_id = ?`)
    .run(CLAIMED_AT, EVENT_ID, REQUEST_ID, MUTATION_ID, PHOTO_ID), /invalid admin preview/u)
  assert.equal(current(database).status, 'PENDING'); assert.equal(auditCount(database), 0)
})

test('duplicate event ID aborts the second transition atomically', (context) => {
  const database = databaseThrough(); context.after(() => database.close())
  seedPhoto(database); seedPhoto(database, OTHER_PHOTO_ID)
  oldInitialize(database); oldInitialize(database, OTHER_PHOTO_ID); auditedClaim(database)
  assert.throws(() => auditedClaim(database, {
    photoId: OTHER_PHOTO_ID, attemptId: OTHER_ATTEMPT_ID,
    eventId: EVENT_ID, mutationId: OTHER_MUTATION_ID,
  }), /UNIQUE constraint failed/u)
  assert.equal(current(database, OTHER_PHOTO_ID).status, 'PENDING')
  assert.equal(history(database, OTHER_PHOTO_ID), undefined); assert.equal(auditCount(database), 1)
})

test('duplicate mutation identity aborts even when actor or action scope could differ', (context) => {
  const database = databaseThrough(); context.after(() => database.close())
  seedPhoto(database); seedPhoto(database, OTHER_PHOTO_ID)
  oldInitialize(database); oldInitialize(database, OTHER_PHOTO_ID); auditedClaim(database)
  assert.throws(() => auditedClaim(database, {
    photoId: OTHER_PHOTO_ID, attemptId: OTHER_ATTEMPT_ID,
    eventId: OTHER_EVENT_ID, mutationId: MUTATION_ID,
  }), /UNIQUE constraint failed/u)
  assert.equal(current(database, OTHER_PHOTO_ID).status, 'PENDING'); assert.equal(auditCount(database), 1)
})

test('Audit INSERT failure rolls back Current and History', (context) => {
  const database = pendingFixture(); context.after(() => database.close())
  database.exec(`CREATE TRIGGER test_audit_abort BEFORE INSERT ON gallery_audit_log
    WHEN NEW.action LIKE 'preview.%' BEGIN SELECT RAISE(ABORT, 'test audit abort'); END`)
  assert.throws(() => auditedClaim(database), /test audit abort/u)
  assert.equal(current(database).status, 'PENDING'); assert.equal(history(database), undefined)
  assert.equal(auditCount(database), 0)
})

test('History trigger failure rolls back Current and Audit', (context) => {
  const database = pendingFixture(); context.after(() => database.close())
  database.exec(`CREATE TRIGGER test_history_abort BEFORE INSERT ON gallery_admin_preview_attempts
    BEGIN SELECT RAISE(ABORT, 'test history abort'); END`)
  assert.throws(() => auditedClaim(database), /test history abort/u)
  assert.equal(current(database).status, 'PENDING'); assert.equal(history(database), undefined)
  assert.equal(auditCount(database), 0)
})

test('claimed SHA guard failure rolls back Current History and Audit', (context) => {
  const database = pendingFixture(); context.after(() => database.close())
  assert.throws(() => auditedClaim(database, { sha: 'c'.repeat(64) }),
    /invalid admin preview claimed source transition/u)
  assert.equal(current(database).status, 'PENDING'); assert.equal(history(database), undefined)
  assert.equal(auditCount(database), 0)
})

test('CAS zero-row produces no audit record', (context) => {
  const database = pendingFixture(); context.after(() => database.close())
  assert.equal(auditedClaim(database, { photoId: OTHER_PHOTO_ID }).changes, 0)
  assert.equal(current(database).status, 'PENDING'); assert.equal(auditCount(database), 0)
})

test('concurrent transition has one CAS winner and one audit', (context) => {
  const database = pendingFixture(); context.after(() => database.close())
  assert.equal(auditedClaim(database).changes, 1)
  assert.equal(auditedClaim(database, {
    attemptId: OTHER_ATTEMPT_ID, eventId: OTHER_EVENT_ID, mutationId: OTHER_MUTATION_ID,
  }).changes, 0)
  assert.equal(current(database).attempt_id, ATTEMPT_ID)
  assert.equal(history(database).attempt_id, ATTEMPT_ID); assert.equal(auditCount(database), 1)
})

test('generated audit details have the fixed six-field schema and no arbitrary data', (context) => {
  const database = pendingFixture(); context.after(() => database.close()); auditedClaim(database)
  const detailsJson = database.prepare(
    'SELECT details_json FROM gallery_audit_log WHERE id = ?',
  ).get(EVENT_ID).details_json
  assert.equal(detailsJson, JSON.stringify({
    attemptId: ATTEMPT_ID, beforeStatus: 'PENDING', afterStatus: 'PROCESSING',
    version: 2, revision: 1, mutationId: MUTATION_ID,
  }))
  assert.deepEqual(Object.keys(JSON.parse(detailsJson)), [
    'attemptId', 'beforeStatus', 'afterStatus', 'version', 'revision', 'mutationId',
  ])
})

test('audit occurredAt policy exactly follows mutation updatedAt', (context) => {
  const database = pendingFixture(); context.after(() => database.close()); auditedClaim(database)
  const audit = database.prepare('SELECT created_at FROM gallery_audit_log WHERE id = ?').get(EVENT_ID)
  assert.equal(audit.created_at, current(database).updated_at)
  assert.equal(audit.created_at, CLAIMED_AT)
})

test('existing gallery_audit_log actions remain compatible', (context) => {
  const database = databaseThrough(); context.after(() => database.close())
  database.prepare(`INSERT INTO gallery_audit_log (
    id, actor_type, actor_id, action, request_id, idempotency_key, details_json, created_at
  ) VALUES (?, 'admin', ?, 'photo.hidden', ?, ?, ?, ?)`)
    .run('legacy-audit-id', 'admin@example.com', 'legacy-request', 'legacy-idempotency',
      JSON.stringify({ existing: true }), CREATED_AT)
  assert.deepEqual(JSON.parse(database.prepare(
    'SELECT details_json FROM gallery_audit_log WHERE id = ?',
  ).get('legacy-audit-id').details_json), { existing: true })
})
