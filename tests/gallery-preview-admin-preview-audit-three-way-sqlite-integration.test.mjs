import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import { parseGalleryAdminPreviewAuditDescriptor } from '../gallery-preview/functions/_lib/galleryAdminPreviewAuditContract.ts'
import { reconcileGalleryAdminPreviewAudit } from '../gallery-preview/functions/_lib/galleryAdminPreviewAuditReconciliationContract.ts'
import { GalleryAdminPreviewAuditReconciliationReader } from '../gallery-preview/functions/_lib/galleryAdminPreviewAuditReconciliationReader.ts'
import { GALLERY_ADMIN_PREVIEW_FAILED_SQL } from '../gallery-preview/functions/_lib/galleryAdminPreviewFailedService.ts'

const PHOTO = 'photo_723e4567-e89b-42d3-a456-426614174001'
const OTHER_PHOTO = 'photo_723e4567-e89b-42d3-a456-426614174002'
const ATTEMPT = 'attempt_723e4567-e89b-42d3-a456-426614174003'
const OTHER_ATTEMPT = 'attempt_723e4567-e89b-42d3-a456-426614174004'
const SHA = 'a'.repeat(64)
const TIMES = ['2026-10-27T01:00:00.000Z', '2026-10-27T01:01:00.000Z',
  '2026-10-27T01:02:00.000Z', '2026-10-27T01:03:00.000Z']
const MIGRATIONS = ['0001_gallery.sql', '0002_gallery_business_idempotency.sql',
  '0003_gallery_admin_preview_derivatives.sql', '0004_gallery_admin_preview_claimed_source.sql',
  '0005_gallery_admin_preview_audit_preparation.sql']
const TEST_ONLY_SYNTHETIC_AUDITED_MUTATION = true

const transitions = {
  initialize: ['preview.initialized', null, 'PENDING', 1, 0, null],
  claim: ['preview.processing_claimed', 'PENDING', 'PROCESSING', 2, 1, ATTEMPT],
  ready: ['preview.ready', 'PROCESSING', 'READY', 2, 2, ATTEMPT],
  failed: ['preview.processing_failed', 'PROCESSING', 'FAILED', 2, 2, ATTEMPT],
  retireReady: ['preview.retired', 'READY', 'RETIRED', 2, 3, ATTEMPT],
  retireFailed: ['preview.retired', 'FAILED', 'RETIRED', 2, 3, ATTEMPT],
}

function identities(index) {
  const suffix = String(index).padStart(12, '0')
  return {
    eventId: `audit_723e4567-e89b-42d3-a456-${suffix}`,
    mutationId: `mutation_723e4567-e89b-42d3-a456-${suffix}`,
    requestId: `request_723e4567-e89b-42d3-a456-${suffix}`,
  }
}

function descriptor(kind, index, overrides = {}) {
  const [action, beforeStatus, afterStatus, version, revision, attemptId] = transitions[kind]
  const value = { ...identities(index), actorType: 'system', actorId: null,
    action, photoId: PHOTO, attemptId, beforeStatus, afterStatus, version, revision,
    occurredAt: TIMES[revision], ...overrides }
  parseGalleryAdminPreviewAuditDescriptor(value)
  return Object.freeze(value)
}

function command(target, expectedCurrent = null, expectedHistory = null) {
  return { target, expectedCurrent, expectedHistory }
}

function key(attemptId = ATTEMPT) {
  return `admin-preview/${PHOTO}/v2/${attemptId}/preview.webp`
}

function database() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON')
  for (const migration of MIGRATIONS) {
    sqlite.exec(readFileSync(new URL(`../migrations/gallery/${migration}`, import.meta.url), 'utf8'))
  }
  sqlite.prepare(`INSERT INTO gallery_submissions (
    id, source, status, draft_expires_at, expected_photo_count, created_at
  ) VALUES (?, 'admin', 'pending', ?, 2, ?)`).run(
    'submission_723e4567-e89b-42d3-a456-426614174009', TIMES[3], TIMES[0])
  seedPhoto(sqlite, PHOTO, 0)
  return sqlite
}

function seedPhoto(sqlite, photoId, sortOrder) {
  sqlite.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, original_object_key, original_sha256, original_mime_type,
    original_bytes, created_at, updated_at
  ) VALUES (?, ?, 'pending', ?, ?, '2026-10-27', 'Photographer', ?, ?, 'image/jpeg', 100, ?, ?)`)
    .run(photoId, 'submission_723e4567-e89b-42d3-a456-426614174009', sortOrder,
      `upload-${sortOrder}`, `original/${photoId}.jpg`, SHA, TIMES[0], TIMES[0])
}

function fencing(target) {
  return [target.eventId, target.actorType, target.actorId, target.requestId,
    target.action, target.mutationId]
}

function auditedInitialize(sqlite, target = descriptor('initialize', 10)) {
  assert.equal(TEST_ONLY_SYNTHETIC_AUDITED_MUTATION, true)
  return sqlite.prepare(`INSERT INTO gallery_admin_preview_derivatives (
    photo_id, version, status, revision, created_at, updated_at,
    last_audit_event_id, last_actor_type, last_actor_id, last_request_id,
    last_audit_action, last_mutation_id
  ) VALUES (?, 1, 'PENDING', 0, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(PHOTO, TIMES[0], TIMES[0], ...fencing(target))
}

function auditedClaim(sqlite, target = descriptor('claim', 11), attemptId = ATTEMPT) {
  assert.equal(TEST_ONLY_SYNTHETIC_AUDITED_MUTATION, true)
  return sqlite.prepare(`UPDATE gallery_admin_preview_derivatives SET
    version=2, status='PROCESSING', attempt_id=?, object_key=?, claimed_source_sha256=?,
    revision=revision+1, updated_at=?, last_audit_event_id=?, last_actor_type=?,
    last_actor_id=?, last_request_id=?, last_audit_action=?, last_mutation_id=?
    WHERE photo_id=? AND status='PENDING' AND version=1 AND revision=0`)
    .run(attemptId, key(attemptId), SHA, TIMES[1], ...fencing(target), PHOTO)
}

function auditedComplete(sqlite, kind, target = descriptor(kind, kind === 'ready' ? 12 : 13)) {
  assert.equal(TEST_ONLY_SYNTHETIC_AUDITED_MUTATION, true)
  if (kind === 'ready') {
    return sqlite.prepare(`UPDATE gallery_admin_preview_derivatives SET status='READY', source_sha256=?,
      mime_type='image/webp', byte_length=100, width=100, height=100, completed_at=?,
      revision=revision+1, updated_at=?, last_audit_event_id=?, last_actor_type=?,
      last_actor_id=?, last_request_id=?, last_audit_action=?, last_mutation_id=?
      WHERE photo_id=? AND status='PROCESSING' AND revision=1 AND attempt_id=?`)
      .run(SHA, TIMES[2], TIMES[2], ...fencing(target), PHOTO, ATTEMPT)
  }
  return sqlite.prepare(`UPDATE gallery_admin_preview_derivatives SET status='FAILED',
    error_code='PROCESSING_FAILED', revision=revision+1, updated_at=?,
    last_audit_event_id=?, last_actor_type=?, last_actor_id=?, last_request_id=?,
    last_audit_action=?, last_mutation_id=?
    WHERE photo_id=? AND status='PROCESSING' AND revision=1 AND attempt_id=?`)
    .run(TIMES[2], ...fencing(target), PHOTO, ATTEMPT)
}

function auditedRetire(sqlite, source) {
  const target = descriptor(source === 'READY' ? 'retireReady' : 'retireFailed', 14)
  return sqlite.prepare(`UPDATE gallery_admin_preview_derivatives SET status='RETIRED',
    revision=revision+1, updated_at=?, last_audit_event_id=?, last_actor_type=?,
    last_actor_id=?, last_request_id=?, last_audit_action=?, last_mutation_id=?
    WHERE photo_id=? AND status=? AND revision=2 AND attempt_id=?`)
    .run(TIMES[3], ...fencing(target), PHOTO, source, ATTEMPT)
}

function d1(sqlite, options = {}) {
  return {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async first() {
              if (options.throwRead) throw new Error('test read unavailable')
              const row = sqlite.prepare(sql).get(...values) ?? null
              return options.mutateRow ? options.mutateRow(row) : row
            },
          }
        },
      }
    },
  }
}

async function read(sqlite, target, expectedCurrent = null, expectedHistory = null, options) {
  return new GalleryAdminPreviewAuditReconciliationReader(d1(sqlite, options))
    .read(command(target, expectedCurrent, expectedHistory))
}

function decide(target, evidence, expectedCurrent = null, expectedHistory = null) {
  const result = reconcileGalleryAdminPreviewAudit(command(target, expectedCurrent, expectedHistory), evidence)
  assert.equal(result.safeRetry, 'FORBIDDEN')
  assert.equal(result.cleanupAllowed, false)
  return result.outcome
}

function counts(sqlite) {
  return {
    current: sqlite.prepare('SELECT count(*) AS count FROM gallery_admin_preview_derivatives').get().count,
    history: sqlite.prepare('SELECT count(*) AS count FROM gallery_admin_preview_attempts').get().count,
    audit: sqlite.prepare("SELECT count(*) AS count FROM gallery_audit_log WHERE action LIKE 'preview.%'").get().count,
  }
}

function snapshotDatabase(sqlite) {
  return structuredClone({
    current: sqlite.prepare(`SELECT * FROM gallery_admin_preview_derivatives
      ORDER BY photo_id`).all(),
    history: sqlite.prepare(`SELECT * FROM gallery_admin_preview_attempts
      ORDER BY photo_id, attempt_id`).all(),
    audit: sqlite.prepare(`SELECT * FROM gallery_audit_log
      ORDER BY id`).all(),
  })
}

for (const [name, arrange, target] of [
  ['Initialize', (db) => auditedInitialize(db), descriptor('initialize', 10)],
  ['Claim', (db) => { auditedInitialize(db); auditedClaim(db) }, descriptor('claim', 11)],
  ['READY', (db) => { auditedInitialize(db); auditedClaim(db); auditedComplete(db, 'ready') }, descriptor('ready', 12)],
  ['FAILED', (db) => { auditedInitialize(db); auditedClaim(db); auditedComplete(db, 'failed') }, descriptor('failed', 13)],
  ['RETIRE from READY', (db) => { auditedInitialize(db); auditedClaim(db); auditedComplete(db, 'ready'); auditedRetire(db, 'READY') }, descriptor('retireReady', 14)],
  ['RETIRE from FAILED', (db) => { auditedInitialize(db); auditedClaim(db); auditedComplete(db, 'failed'); auditedRetire(db, 'FAILED') }, descriptor('retireFailed', 14)],
]) test(`${name} uses real triggers and reconciles committed`, async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); arrange(sqlite)
  const evidence = await read(sqlite, target)
  assert.equal(evidence.kind, 'READ_RESULT')
  assert.equal(decide(target, evidence), 'CONFIRMED_COMMITTED')
})

for (const [name, terminal, target] of [
  ['Initialize Claim READY', 'ready', descriptor('initialize', 10)],
  ['Initialize Claim FAILED', 'failed', descriptor('claim', 11)],
]) test(`${name} transports legitimate historical and later Audit`, async (context) => {
  const sqlite = database(); context.after(() => sqlite.close())
  auditedInitialize(sqlite); auditedClaim(sqlite); auditedComplete(sqlite, terminal)
  const evidence = await read(sqlite, target)
  assert.equal(evidence.kind, 'READ_RESULT'); assert.equal(evidence.auditedChain.length, 3 - target.revision)
  assert.equal(decide(target, evidence), 'CONFIRMED_COMMITTED')
})

test('exact unchanged pre-state is confirmed not committed and CAS zero creates no Audit', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); auditedInitialize(sqlite)
  const absent = descriptor('claim', 21)
  assert.equal(auditedClaim(sqlite, absent, OTHER_ATTEMPT).changes, 1)
  const loser = descriptor('claim', 22, { attemptId: OTHER_ATTEMPT })
  const expected = await read(sqlite, loser)
  assert.equal(expected.kind, 'READ_RESULT')
  const before = snapshotDatabase(sqlite)
  let dispatches = 0
  const mutation = (() => { dispatches += 1; return auditedClaim(sqlite, loser, OTHER_ATTEMPT) })()
  assert.equal(mutation.changes, 0)
  assert.equal(dispatches, 1)
  assert.deepEqual(snapshotDatabase(sqlite), before)
  const evidence = await read(sqlite, loser, expected.current, expected.history)
  assert.equal(decide(loser, evidence, expected.current, expected.history), 'CONFIRMED_NOT_COMMITTED')
})

for (const [name, target] of [
  ['event identity collision', descriptor('initialize', 10, { photoId: OTHER_PHOTO })],
  ['mutation identity collision', descriptor('claim', 23, { mutationId: descriptor('initialize', 10).mutationId })],
]) test(`${name} fails closed through Reader and Pure Contract`, async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); auditedInitialize(sqlite)
  const evidence = await read(sqlite, target)
  assert.equal(evidence.kind, 'DATA_INTEGRITY_FAILURE')
  assert.equal(decide(target, evidence), 'INTEGRITY_MISMATCH')
})

test('stale fencing and legacy unaudited Current remain distinct fail-closed outcomes', async (context) => {
  const stale = database(); context.after(() => stale.close()); auditedInitialize(stale); auditedClaim(stale)
  stale.prepare(GALLERY_ADMIN_PREVIEW_FAILED_SQL).run('PROCESSING_FAILED', TIMES[2], PHOTO, TIMES[0],
    TIMES[2], ATTEMPT, key(), TIMES[1])
  const target = descriptor('claim', 11)
  assert.equal(decide(target, await read(stale, target)), 'STALE_AUDIT_FENCING')

  const legacy = database(); context.after(() => legacy.close())
  legacy.prepare(`INSERT INTO gallery_admin_preview_derivatives
    (photo_id,version,status,revision,created_at,updated_at) VALUES (?,1,'PENDING',0,?,?)`)
    .run(PHOTO, TIMES[0], TIMES[0])
  assert.equal(decide(target, await read(legacy, target)), 'AMBIGUOUS_OUTCOME')
})

test('missing Audit and missing History never confirm committed', async (context) => {
  const missingAudit = database(); context.after(() => missingAudit.close()); auditedInitialize(missingAudit); auditedClaim(missingAudit)
  missingAudit.prepare("DELETE FROM gallery_audit_log WHERE action='preview.processing_claimed'").run()
  const target = descriptor('claim', 11)
  const auditEvidence = await read(missingAudit, target)
  assert.equal(auditEvidence.kind, 'DATA_INTEGRITY_FAILURE')
  assert.notEqual(decide(target, auditEvidence), 'CONFIRMED_COMMITTED')

  const missingHistory = database(); context.after(() => missingHistory.close()); auditedInitialize(missingHistory); auditedClaim(missingHistory)
  missingHistory.exec('DROP TRIGGER gallery_admin_preview_attempt_delete_disabled')
  missingHistory.prepare('DELETE FROM gallery_admin_preview_attempts WHERE photo_id=?').run(PHOTO)
  const historyEvidence = await read(missingHistory, target)
  assert.equal(historyEvidence.kind, 'READ_RESULT')
  assert.equal(decide(target, historyEvidence), 'INTEGRITY_MISMATCH')
})

for (const [name, trigger] of [
  ['Audit', `CREATE TRIGGER test_abort BEFORE INSERT ON gallery_audit_log
    WHEN NEW.action LIKE 'preview.%' BEGIN SELECT RAISE(ABORT, 'test audit abort'); END`],
  ['History', `CREATE TRIGGER test_abort BEFORE UPDATE ON gallery_admin_preview_attempts
    BEGIN SELECT RAISE(ABORT, 'test history abort'); END`],
]) test(`${name} trigger ABORT rolls back Current History Audit and fencing`, async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); auditedInitialize(sqlite); auditedClaim(sqlite)
  const target = descriptor('ready', 12)
  const expected = await read(sqlite, target)
  assert.equal(expected.kind, 'READ_RESULT')
  const before = snapshotDatabase(sqlite)
  sqlite.exec(trigger)
  let dispatches = 0
  assert.throws(() => { dispatches += 1; auditedComplete(sqlite, 'ready', target) },
    /test (?:audit|history) abort/u)
  assert.equal(dispatches, 1)
  assert.deepEqual(snapshotDatabase(sqlite), before)
  const evidence = await read(sqlite, target, expected.current, expected.history)
  assert.equal(decide(target, evidence, expected.current, expected.history), 'CONFIRMED_NOT_COMMITTED')
})

test('commit-then-throw is confirmed only by a new authoritative read without retry', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); auditedInitialize(sqlite)
  let dispatches = 0
  assert.throws(() => { dispatches += 1; auditedClaim(sqlite); throw new Error('after commit') }, /after commit/u)
  const target = descriptor('claim', 11)
  assert.equal(decide(target, await read(sqlite, target)), 'CONFIRMED_COMMITTED')
  assert.equal(dispatches, 1); assert.deepEqual(counts(sqlite), { current: 1, history: 1, audit: 2 })
})

for (const [name, corrupt] of [
  ['duplicate revision', (db) => insertAudit(db, descriptor('claim', 31))],
  ['cross-attempt', (db) => db.prepare("UPDATE gallery_audit_log SET details_json=json_set(details_json,'$.attemptId',?) WHERE action='preview.processing_claimed'").run(OTHER_ATTEMPT)],
  ['cross-version', (db) => db.prepare("UPDATE gallery_audit_log SET action='preview.retired', details_json=json_set(details_json,'$.attemptId',NULL,'$.beforeStatus','PENDING','$.afterStatus','RETIRED','$.version',1) WHERE action='preview.processing_claimed'").run()],
  ['malformed Audit', (db) => db.prepare("UPDATE gallery_audit_log SET details_json='{}' WHERE action='preview.processing_claimed'").run()],
  ['unknown preview action', (db) => db.prepare("UPDATE gallery_audit_log SET action='preview.unknown' WHERE action='preview.processing_claimed'").run()],
  ['missing intermediate', (db) => db.prepare("DELETE FROM gallery_audit_log WHERE action='preview.processing_claimed'").run()],
]) test(`${name} produces Reader integrity failure and never false committed`, async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); auditedInitialize(sqlite); auditedClaim(sqlite); auditedComplete(sqlite, 'ready')
  corrupt(sqlite)
  const target = descriptor('ready', 12)
  const evidence = await read(sqlite, target)
  assert.equal(evidence.kind, 'DATA_INTEGRITY_FAILURE')
  assert.equal(decide(target, evidence), 'INTEGRITY_MISMATCH')
})

function insertAudit(sqlite, audit) {
  sqlite.prepare(`INSERT INTO gallery_audit_log (
    id, actor_type, action, photo_id, request_id, idempotency_key, details_json, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(audit.eventId, audit.actorType, audit.action, audit.photoId, audit.requestId, audit.mutationId,
      JSON.stringify({ attemptId: audit.attemptId, beforeStatus: audit.beforeStatus,
        afterStatus: audit.afterStatus, version: audit.version, revision: audit.revision,
        mutationId: audit.mutationId }), audit.occurredAt)
}

test('query exception and malformed Reader row map through Pure Contract without side effects', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); auditedInitialize(sqlite)
  const target = descriptor('claim', 40)
  const unavailable = await read(sqlite, target, null, null, { throwRead: true })
  assert.equal(unavailable.kind, 'READ_UNAVAILABLE')
  assert.equal(decide(target, unavailable), 'AUTHORITATIVE_READ_UNAVAILABLE')
  const malformed = await read(sqlite, target, null, null, {
    mutateRow: (row) => ({ ...row, chain_count: 99 }),
  })
  assert.equal(malformed.kind, 'DATA_INTEGRITY_FAILURE')
  assert.equal(decide(target, malformed), 'INTEGRITY_MISMATCH')
  assert.deepEqual(counts(sqlite), { current: 1, history: 0, audit: 1 })
})

test('local adapter exposes only the fixed read interface', () => {
  const sqlite = database()
  try {
    assert.deepEqual(Object.keys(d1(sqlite)), ['prepare'])
  } finally {
    sqlite.close()
  }
})
