import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import {
  GALLERY_ADMIN_PREVIEW_AUDIT_RECONCILIATION_SQL,
  GalleryAdminPreviewAuditReconciliationReader,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewAuditReconciliationReader.ts'
import { reconcileGalleryAdminPreviewAudit } from '../gallery-preview/functions/_lib/galleryAdminPreviewAuditReconciliationContract.ts'

const PHOTO = 'photo_623e4567-e89b-42d3-a456-426614174001'
const OTHER_PHOTO = 'photo_623e4567-e89b-42d3-a456-426614174002'
const ATTEMPT = 'attempt_623e4567-e89b-42d3-a456-426614174003'
const OTHER_ATTEMPT = 'attempt_623e4567-e89b-42d3-a456-426614174004'
const SHA = 'a'.repeat(64)
const TIMES = ['2026-10-26T03:00:00.000Z', '2026-10-26T03:01:00.000Z',
  '2026-10-26T03:02:00.000Z', '2026-10-26T03:03:00.000Z']
const MIGRATIONS = ['0001_gallery.sql', '0002_gallery_business_idempotency.sql',
  '0003_gallery_admin_preview_derivatives.sql', '0004_gallery_admin_preview_claimed_source.sql',
  '0005_gallery_admin_preview_audit_preparation.sql']

const transitions = {
  initialize: ['preview.initialized', null, 'PENDING', 1, 0, null],
  claim: ['preview.processing_claimed', 'PENDING', 'PROCESSING', 2, 1, ATTEMPT],
  failed: ['preview.processing_failed', 'PROCESSING', 'FAILED', 2, 2, ATTEMPT],
  ready: ['preview.ready', 'PROCESSING', 'READY', 2, 2, ATTEMPT],
  retireProcessing: ['preview.retired', 'PROCESSING', 'RETIRED', 2, 2, ATTEMPT],
  retireFailed: ['preview.retired', 'FAILED', 'RETIRED', 2, 3, ATTEMPT],
}

function ids(index) {
  return {
    eventId: `audit_623e4567-e89b-42d3-a456-${String(index + 10).padStart(12, '0')}`,
    mutationId: `mutation_623e4567-e89b-42d3-a456-${String(index + 40).padStart(12, '0')}`,
    requestId: `request_623e4567-e89b-42d3-a456-${String(index + 70).padStart(12, '0')}`,
  }
}

function descriptor(kind, index = transitions[kind][4], overrides = {}) {
  const [action, beforeStatus, afterStatus, version, revision, attemptId] = transitions[kind]
  return { ...ids(index), actorType: 'system', actorId: null, action, photoId: PHOTO,
    attemptId, beforeStatus, afterStatus, version, revision, occurredAt: TIMES[revision], ...overrides }
}

function command(target) {
  return { target, expectedCurrent: null, expectedHistory: null }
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
    'submission_623e4567-e89b-42d3-a456-426614174009', TIMES[3], TIMES[0])
  insertPhoto(sqlite, PHOTO, 0)
  return sqlite
}

function insertPhoto(sqlite, photoId, sortOrder) {
  sqlite.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, original_object_key, original_sha256, original_mime_type,
    original_bytes, created_at, updated_at
  ) VALUES (?, ?, 'pending', ?, ?, '2026-10-26', '攝影者', ?, ?, 'image/jpeg', 100, ?, ?)`)
    .run(photoId, 'submission_623e4567-e89b-42d3-a456-426614174009', sortOrder,
      `upload-${sortOrder}`, `original/${photoId}.jpg`, SHA, TIMES[0], TIMES[0])
}

function initialize(sqlite, target = descriptor('initialize')) {
  sqlite.prepare(`INSERT INTO gallery_admin_preview_derivatives (
    photo_id, version, status, revision, created_at, updated_at,
    last_audit_event_id, last_actor_type, last_actor_id, last_request_id,
    last_audit_action, last_mutation_id
  ) VALUES (?, 1, 'PENDING', 0, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(PHOTO, TIMES[0], TIMES[0], target.eventId, target.actorType, target.actorId,
      target.requestId, target.action, target.mutationId)
}

function claim(sqlite, target = descriptor('claim')) {
  sqlite.prepare(`UPDATE gallery_admin_preview_derivatives SET
    version = 2, status = 'PROCESSING', attempt_id = ?, object_key = ?,
    claimed_source_sha256 = ?, revision = 1, updated_at = ?,
    last_audit_event_id = ?, last_actor_type = ?, last_actor_id = ?, last_request_id = ?,
    last_audit_action = ?, last_mutation_id = ? WHERE photo_id = ?`)
    .run(ATTEMPT, key(ATTEMPT), SHA, TIMES[1], target.eventId, target.actorType, target.actorId,
      target.requestId, target.action, target.mutationId, PHOTO)
}

function complete(sqlite, kind, target = descriptor(kind)) {
  if (kind === 'ready') {
    sqlite.prepare(`UPDATE gallery_admin_preview_derivatives SET status='READY', source_sha256=?,
      mime_type='image/webp', byte_length=100, width=100, height=100, completed_at=?,
      revision=2, updated_at=?, last_audit_event_id=?, last_actor_type=?, last_actor_id=?,
      last_request_id=?, last_audit_action=?, last_mutation_id=? WHERE photo_id=?`)
      .run(SHA, TIMES[2], TIMES[2], target.eventId, target.actorType, target.actorId,
        target.requestId, target.action, target.mutationId, PHOTO)
  } else {
    sqlite.prepare(`UPDATE gallery_admin_preview_derivatives SET status='FAILED', error_code='PROCESSING_FAILED',
      revision=2, updated_at=?, last_audit_event_id=?, last_actor_type=?, last_actor_id=?,
      last_request_id=?, last_audit_action=?, last_mutation_id=? WHERE photo_id=?`)
      .run(TIMES[2], target.eventId, target.actorType, target.actorId, target.requestId,
        target.action, target.mutationId, PHOTO)
  }
}

function retire(sqlite, target = descriptor('retireFailed')) {
  sqlite.prepare(`UPDATE gallery_admin_preview_derivatives SET status='RETIRED', revision=3,
    updated_at=?, last_audit_event_id=?, last_actor_type=?, last_actor_id=?, last_request_id=?,
    last_audit_action=?, last_mutation_id=? WHERE photo_id=?`)
    .run(TIMES[3], target.eventId, target.actorType, target.actorId, target.requestId,
      target.action, target.mutationId, PHOTO)
}

function key(attempt = ATTEMPT) {
  return `admin-preview/${PHOTO}/v2/${attempt}/preview.webp`
}

function d1(sqlite, hooks = {}) {
  return {
    prepare(sql) {
      hooks.sql?.(sql)
      return { bind(...values) {
        hooks.bind?.(values)
        return { async first() {
          if (hooks.throwRead) throw new Error('read unavailable')
          const row = sqlite.prepare(sql).get(...values) ?? null
          return hooks.row ? hooks.row(row) : row
        } }
      } }
    },
  }
}

async function read(sqlite, target, hooks) {
  return new GalleryAdminPreviewAuditReconciliationReader(d1(sqlite, hooks)).read(command(target))
}

for (const [name, arrange, kind] of [
  ['Initialize', (db) => initialize(db), 'initialize'],
  ['Claim', (db) => { initialize(db); claim(db) }, 'claim'],
  ['FAILED', (db) => { initialize(db); claim(db); complete(db, 'failed') }, 'failed'],
  ['READY', (db) => { initialize(db); claim(db); complete(db, 'ready') }, 'ready'],
  ['RETIRE', (db) => { initialize(db); claim(db); complete(db, 'failed'); retire(db) }, 'retireFailed'],
]) test(`real SQLite reads exact ${name} Audit evidence`, async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); arrange(sqlite)
  const target = descriptor(kind)
  const result = await read(sqlite, target)
  assert.equal(result.kind, 'READ_RESULT')
  assert.equal(result.targetAudit.kind, 'FOUND')
  assert.equal(result.latestAudit.kind, 'FOUND')
  assert.equal(result.mutationAudit.kind, 'FOUND')
})

test('empty Photo returns a complete absence snapshot', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close())
  const result = await read(sqlite, descriptor('claim', 1, { photoId: OTHER_PHOTO }))
  assert.deepEqual(result, { kind: 'READ_RESULT', current: null, history: null,
    targetAudit: { kind: 'NOT_FOUND' }, latestAudit: { kind: 'NOT_FOUND' },
    mutationAudit: { kind: 'NOT_FOUND' }, auditedChain: [] })
})

test('Photo without Current remains distinct from read failure', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close())
  const result = await read(sqlite, descriptor('claim'))
  assert.equal(result.kind, 'READ_RESULT'); assert.equal(result.current, null)
})

test('legacy unaudited Current is returned without fabricated Audit', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close())
  sqlite.prepare(`INSERT INTO gallery_admin_preview_derivatives
    (photo_id,version,status,revision,created_at,updated_at) VALUES (?,1,'PENDING',0,?,?)`)
    .run(PHOTO, TIMES[0], TIMES[0])
  const result = await read(sqlite, descriptor('claim'))
  assert.equal(result.kind, 'READ_RESULT'); assert.equal(result.latestAudit.kind, 'NOT_FOUND')
})

test('valid descendant chain includes every audited transition', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close())
  initialize(sqlite); claim(sqlite); complete(sqlite, 'failed'); retire(sqlite)
  const result = await read(sqlite, descriptor('claim'))
  assert.equal(result.kind, 'READ_RESULT'); assert.equal(result.auditedChain.length, 3)
  assert.equal(reconcileGalleryAdminPreviewAudit(command(descriptor('claim')), result).outcome,
    'CONFIRMED_COMMITTED')
})

test('same-millisecond audited events remain deterministically transported', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close())
  initialize(sqlite); claim(sqlite)
  sqlite.prepare(`UPDATE gallery_audit_log SET created_at=? WHERE action='preview.initialized'`).run(TIMES[1])
  const result = await read(sqlite, descriptor('initialize'))
  assert.equal(result.kind, 'READ_RESULT'); assert.equal(result.auditedChain.length, 2)
})

test('missing intermediate event cannot produce a complete descendant chain', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close())
  initialize(sqlite); claim(sqlite); complete(sqlite, 'failed'); retire(sqlite)
  sqlite.prepare(`DELETE FROM gallery_audit_log WHERE action='preview.processing_failed'`).run()
  const result = await read(sqlite, descriptor('claim'))
  assert.equal(result.kind, 'DATA_INTEGRITY_FAILURE')
})

test('unexpected preview action is transported and rejected', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite); claim(sqlite)
  sqlite.prepare(`INSERT INTO gallery_audit_log (
    id, actor_type, action, photo_id, request_id, idempotency_key, details_json, created_at
  ) VALUES (?, 'system', 'preview.unexpected', ?, ?, ?, ?, ?)`)
    .run(ids(8).eventId, PHOTO, ids(8).requestId, ids(8).mutationId,
      JSON.stringify({ attemptId: ATTEMPT, beforeStatus: 'PENDING', afterStatus: 'PROCESSING',
        version: 2, revision: 1, mutationId: ids(8).mutationId }), TIMES[1])
  assert.equal((await read(sqlite, descriptor('claim'))).kind, 'DATA_INTEGRITY_FAILURE')
})

for (const [name, createdAt, details] of [
  ['before target', '2026-10-26T02:59:00.000Z', '{}'],
  ['after latest', '2026-10-26T03:04:00.000Z', '{}'],
  ['same millisecond', TIMES[1], '{}'],
]) test(`malformed preview Audit ${name} fails closed`, async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite); claim(sqlite)
  sqlite.prepare(`INSERT INTO gallery_audit_log (
    id, actor_type, action, photo_id, request_id, idempotency_key, details_json, created_at
  ) VALUES (?, 'system', 'preview.processing_failed', ?, ?, ?, ?, ?)`)
    .run(ids(10).eventId, PHOTO, ids(10).requestId, ids(10).mutationId, details, createdAt)
  assert.equal((await read(sqlite, descriptor('claim'))).kind, 'DATA_INTEGRITY_FAILURE')
})

for (const [name, createdAt] of [
  ['before target', '2026-10-26T02:59:00.000Z'],
  ['after latest', '2026-10-26T03:04:00.000Z'],
]) test(`duplicate revision ${name} cannot be silently omitted`, async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite); claim(sqlite)
  const duplicate = descriptor('claim', 11, { occurredAt: createdAt })
  sqlite.prepare(`INSERT INTO gallery_audit_log (
    id, actor_type, action, photo_id, request_id, idempotency_key, details_json, created_at
  ) VALUES (?, 'system', ?, ?, ?, ?, ?, ?)`)
    .run(duplicate.eventId, duplicate.action, PHOTO, duplicate.requestId, duplicate.mutationId,
      JSON.stringify({ attemptId: duplicate.attemptId, beforeStatus: duplicate.beforeStatus,
        afterStatus: duplicate.afterStatus, version: duplicate.version, revision: duplicate.revision,
        mutationId: duplicate.mutationId }), createdAt)
  assert.equal((await read(sqlite, descriptor('claim'))).kind, 'DATA_INTEGRITY_FAILURE')
})

test('unknown preview action outside former time boundary fails closed', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite); claim(sqlite)
  sqlite.prepare(`INSERT INTO gallery_audit_log (
    id, actor_type, action, photo_id, request_id, idempotency_key, details_json, created_at
  ) VALUES (?, 'system', 'preview.unknown', ?, ?, ?, '{}', ?)`)
    .run(ids(12).eventId, PHOTO, ids(12).requestId, ids(12).mutationId, '2026-10-26T02:59:00.000Z')
  assert.equal((await read(sqlite, descriptor('claim'))).kind, 'DATA_INTEGRITY_FAILURE')
})

test('cross-attempt event outside former time boundary cannot confirm committed', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite); claim(sqlite)
  const conflicting = descriptor('claim', 13, { attemptId: OTHER_ATTEMPT,
    occurredAt: '2026-10-26T02:59:00.000Z' })
  sqlite.prepare(`INSERT INTO gallery_audit_log (
    id, actor_type, action, photo_id, request_id, idempotency_key, details_json, created_at
  ) VALUES (?, 'system', ?, ?, ?, ?, ?, ?)`)
    .run(conflicting.eventId, conflicting.action, PHOTO, conflicting.requestId, conflicting.mutationId,
      JSON.stringify({ attemptId: conflicting.attemptId, beforeStatus: conflicting.beforeStatus,
        afterStatus: conflicting.afterStatus, version: conflicting.version, revision: conflicting.revision,
        mutationId: conflicting.mutationId }), conflicting.occurredAt)
  assert.equal((await read(sqlite, descriptor('claim'))).kind, 'DATA_INTEGRITY_FAILURE')
})

test('conflicting transition outside former time boundary fails closed', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite); claim(sqlite)
  const conflicting = descriptor('claim', 14, { occurredAt: '2026-10-26T02:58:00.000Z' })
  sqlite.prepare(`INSERT INTO gallery_audit_log (
    id, actor_type, action, photo_id, request_id, idempotency_key, details_json, created_at
  ) VALUES (?, 'system', ?, ?, ?, ?, ?, ?)`)
    .run(conflicting.eventId, conflicting.action, PHOTO, conflicting.requestId, conflicting.mutationId,
      JSON.stringify({ attemptId: conflicting.attemptId, beforeStatus: 'READY',
        afterStatus: conflicting.afterStatus, version: conflicting.version, revision: conflicting.revision,
        mutationId: conflicting.mutationId }), conflicting.occurredAt)
  assert.equal((await read(sqlite, descriptor('claim'))).kind, 'DATA_INTEGRITY_FAILURE')
})

test('valid historical Audit before target does not invalidate the target chain', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite); claim(sqlite)
  const result = await read(sqlite, descriptor('claim'))
  assert.equal(result.kind, 'READ_RESULT')
  assert.equal(result.auditedChain.length, 1)
  assert.equal(reconcileGalleryAdminPreviewAudit(command(descriptor('claim')), result).outcome,
    'CONFIRMED_COMMITTED')
})

test('valid Initialize Claim READY history remains a complete audited chain', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite); claim(sqlite); complete(sqlite, 'ready')
  const result = await read(sqlite, descriptor('initialize'))
  assert.equal(result.kind, 'READ_RESULT'); assert.equal(result.auditedChain.length, 3)
  assert.equal(reconcileGalleryAdminPreviewAudit(command(descriptor('initialize')), result).outcome,
    'CONFIRMED_COMMITTED')
})

test('valid Audit for another photo attempt and version is outside this candidate set', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite); claim(sqlite)
  insertPhoto(sqlite, OTHER_PHOTO, 1)
  const unrelated = descriptor('ready', 15, { photoId: OTHER_PHOTO, attemptId: OTHER_ATTEMPT })
  sqlite.prepare(`INSERT INTO gallery_audit_log (
    id, actor_type, action, photo_id, request_id, idempotency_key, details_json, created_at
  ) VALUES (?, 'system', ?, ?, ?, ?, ?, ?)`)
    .run(unrelated.eventId, unrelated.action, OTHER_PHOTO, unrelated.requestId, unrelated.mutationId,
      JSON.stringify({ attemptId: unrelated.attemptId, beforeStatus: unrelated.beforeStatus,
        afterStatus: unrelated.afterStatus, version: unrelated.version, revision: unrelated.revision,
        mutationId: unrelated.mutationId }), unrelated.occurredAt)
  const result = await read(sqlite, descriptor('claim'))
  assert.equal(result.kind, 'READ_RESULT'); assert.equal(result.auditedChain.length, 1)
})

test('valid later audited transition is accepted when authoritative latest matches it', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite); claim(sqlite); complete(sqlite, 'failed')
  const result = await read(sqlite, descriptor('claim'))
  assert.equal(result.kind, 'READ_RESULT'); assert.equal(result.auditedChain.length, 2)
  assert.equal(reconcileGalleryAdminPreviewAudit(command(descriptor('claim')), result).outcome,
    'CONFIRMED_COMMITTED')
})

test('same-millisecond legal-format later transition conflicting with authoritative latest fails closed', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite); claim(sqlite)
  const later = descriptor('ready', 16, { occurredAt: TIMES[1] })
  sqlite.prepare(`INSERT INTO gallery_audit_log (
    id, actor_type, action, photo_id, request_id, idempotency_key, details_json, created_at
  ) VALUES (?, 'system', ?, ?, ?, ?, ?, ?)`)
    .run(later.eventId, later.action, PHOTO, later.requestId, later.mutationId,
      JSON.stringify({ attemptId: later.attemptId, beforeStatus: later.beforeStatus,
        afterStatus: later.afterStatus, version: later.version, revision: later.revision,
        mutationId: later.mutationId }), later.occurredAt)
  assert.equal((await read(sqlite, descriptor('claim'))).kind, 'DATA_INTEGRITY_FAILURE')
})

test('legal-format Claim from another attempt conflicts with the authoritative attempt', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite); claim(sqlite); complete(sqlite, 'ready')
  sqlite.prepare(`UPDATE gallery_audit_log SET details_json=json_set(details_json,
    '$.attemptId', ?) WHERE action='preview.processing_claimed'`).run(OTHER_ATTEMPT)
  assert.equal((await read(sqlite, descriptor('ready'))).kind, 'DATA_INTEGRITY_FAILURE')
})

test('legal-format cross-version branch cannot be treated as one history', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite); claim(sqlite); complete(sqlite, 'ready')
  const retiredPending = descriptor('retireProcessing', 17, {
    action: 'preview.retired', beforeStatus: 'PENDING', afterStatus: 'RETIRED',
    version: 1, revision: 1, attemptId: null, occurredAt: TIMES[1],
  })
  sqlite.prepare(`UPDATE gallery_audit_log SET action=?, details_json=? WHERE action='preview.processing_claimed'`)
    .run(retiredPending.action, JSON.stringify({ attemptId: retiredPending.attemptId,
      beforeStatus: retiredPending.beforeStatus, afterStatus: retiredPending.afterStatus,
      version: retiredPending.version, revision: retiredPending.revision,
      mutationId: descriptor('claim').mutationId }))
  assert.equal((await read(sqlite, descriptor('ready'))).kind, 'DATA_INTEGRITY_FAILURE')
})

test('missing History is visible and Pure Contract fails closed', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close())
  initialize(sqlite); claim(sqlite)
  sqlite.exec('DROP TRIGGER gallery_admin_preview_attempt_delete_disabled')
  sqlite.prepare('DELETE FROM gallery_admin_preview_attempts WHERE photo_id=?').run(PHOTO)
  const result = await read(sqlite, descriptor('claim'))
  assert.equal(result.kind, 'READ_RESULT'); assert.equal(result.history, null)
  assert.equal(reconcileGalleryAdminPreviewAudit(command(descriptor('claim')), result).outcome,
    'INTEGRITY_MISMATCH')
})

test('missing latest Audit is explicit', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite)
  sqlite.exec('PRAGMA foreign_keys = OFF')
  sqlite.prepare('DELETE FROM gallery_audit_log WHERE id=?').run(descriptor('initialize').eventId)
  const result = await read(sqlite, descriptor('initialize'))
  assert.equal(result.kind, 'READ_RESULT'); assert.equal(result.latestAudit.kind, 'NOT_FOUND')
})

test('stale fencing is transported for Pure Contract classification', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite); claim(sqlite)
  sqlite.exec('DROP TRIGGER gallery_admin_preview_audit_update_guard')
  sqlite.prepare(`UPDATE gallery_admin_preview_derivatives SET status='FAILED', error_code='PROCESSING_FAILED',
    revision=2, updated_at=? WHERE photo_id=?`).run(TIMES[2], PHOTO)
  const result = await read(sqlite, descriptor('claim'))
  assert.equal(result.kind, 'READ_RESULT')
  assert.equal(reconcileGalleryAdminPreviewAudit(command(descriptor('claim')), result).outcome,
    'STALE_AUDIT_FENCING')
})

for (const [name, mutate] of [
  ['malformed details', (db) => db.prepare(`UPDATE gallery_audit_log SET details_json='{}'
    WHERE action='preview.processing_claimed'`).run()],
  ['wrong photo', (db) => { insertPhoto(db, OTHER_PHOTO, 1); db.prepare(`UPDATE gallery_audit_log SET photo_id=?
    WHERE action='preview.processing_claimed'`).run(OTHER_PHOTO) }],
  ['cross-attempt', (db) => db.prepare(`UPDATE gallery_audit_log SET details_json=json_set(details_json,
    '$.attemptId', ?) WHERE action='preview.processing_claimed'`).run(OTHER_ATTEMPT)],
  ['duplicate revision', (db) => db.prepare(`UPDATE gallery_audit_log SET details_json=json_set(details_json,
    '$.revision', 0) WHERE action='preview.processing_claimed'`).run()],
]) test(`${name} evidence cannot confirm committed`, async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite); claim(sqlite); mutate(sqlite)
  const result = await read(sqlite, descriptor('claim'))
  if (name === 'malformed details' || name === 'duplicate revision') {
    assert.equal(result.kind, 'DATA_INTEGRITY_FAILURE')
  } else {
    assert.equal(result.kind, 'DATA_INTEGRITY_FAILURE')
  }
})

test('event identity collision fails closed', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite)
  const target = descriptor('initialize', 0, { photoId: OTHER_PHOTO })
  const result = await read(sqlite, target)
  assert.equal(result.kind, 'DATA_INTEGRITY_FAILURE')
})

test('mutation identity collision fails closed', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite)
  const target = descriptor('claim', 1, { mutationId: descriptor('initialize').mutationId })
  const result = await read(sqlite, target)
  assert.equal(result.kind, 'DATA_INTEGRITY_FAILURE')
})

test('query exception maps only to READ_UNAVAILABLE', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close())
  assert.deepEqual(await read(sqlite, descriptor('claim'), { throwRead: true }), { kind: 'READ_UNAVAILABLE' })
})

test('hostile Proxy row fails closed', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close())
  const result = await read(sqlite, descriptor('claim'), { row: () => new Proxy({}, {
    ownKeys() { throw new Error('hostile') },
  }) })
  assert.deepEqual(result, { kind: 'DATA_INTEGRITY_FAILURE' })
})

test('accessor row fails closed without invoking getter', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close())
  let invoked = 0
  const result = await read(sqlite, descriptor('claim'), { row: () => Object.defineProperty({}, 'photo_count', {
    enumerable: true, get() { invoked += 1; throw new Error('getter') },
  }) })
  assert.equal(result.kind, 'DATA_INTEGRITY_FAILURE'); assert.equal(invoked, 0)
})

test('duplicate singleton cardinality fails closed', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close())
  const result = await read(sqlite, descriptor('claim'), { row: (row) => ({ ...row,
    target_count: 2, target_json: JSON.stringify([{}, {}]),
  }) })
  assert.equal(result.kind, 'DATA_INTEGRITY_FAILURE')
})

test('immutable snapshots do not retain D1 row references', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite)
  let raw
  const result = await read(sqlite, descriptor('initialize'), { row: (row) => { raw = row; return row } })
  raw.current_json = '[]'
  assert.equal(result.kind, 'READ_RESULT'); assert.equal(Object.isFrozen(result), true)
  assert.equal(Object.isFrozen(result.current), true); assert.equal(Object.isFrozen(result.auditedChain), true)
})

test('fixed SQL has exactly three binds and no mutation or LIMIT 1', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close())
  let values; let sql
  await read(sqlite, descriptor('claim'), { sql: (value) => { sql = value }, bind: (value) => { values = value } })
  assert.equal(sql, GALLERY_ADMIN_PREVIEW_AUDIT_RECONCILIATION_SQL)
  assert.equal(values.length, 3)
  assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE)\b|SELECT\s+\*|LIMIT\s+1/iu)
})

test('reader performs no mutation side effect', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close()); initialize(sqlite)
  const before = sqlite.prepare('SELECT total_changes() AS changes').get().changes
  await read(sqlite, descriptor('initialize'))
  assert.equal(sqlite.prepare('SELECT total_changes() AS changes').get().changes, before)
})

test('malformed command fails before preparing SQL', async (context) => {
  const sqlite = database(); context.after(() => sqlite.close())
  let prepared = 0
  const reader = new GalleryAdminPreviewAuditReconciliationReader({ prepare() { prepared += 1; throw new Error() } })
  assert.equal((await reader.read({})).kind, 'DATA_INTEGRITY_FAILURE'); assert.equal(prepared, 0)
})

test('source has no retry cleanup Runtime or remote operation', () => {
  assert.doesNotMatch(GALLERY_ADMIN_PREVIEW_AUDIT_RECONCILIATION_SQL,
    /\b(?:retry|cleanup|fetch|put|delete|wrangler)\b/iu)
})
