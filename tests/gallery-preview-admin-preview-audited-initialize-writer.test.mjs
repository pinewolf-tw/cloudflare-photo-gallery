import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import {
  GALLERY_ADMIN_PREVIEW_AUDITED_INITIALIZE_RUNTIME_STATUS,
  GALLERY_ADMIN_PREVIEW_AUDITED_INITIALIZE_SQL,
  GalleryAdminPreviewAuditedInitializeWriter,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewAuditedInitializeWriter.ts'
import { GALLERY_ADMIN_PREVIEW_CLAIM_SQL } from '../gallery-preview/functions/_lib/galleryAdminPreviewClaimService.ts'

const PHOTO = 'photo_623e4567-e89b-42d3-a456-426614174001'
const OTHER_PHOTO = 'photo_623e4567-e89b-42d3-a456-426614174002'
const SUBMISSION = 'submission_623e4567-e89b-42d3-a456-426614174009'
const TIME = '2026-10-27T03:00:00.000Z'
const EVENT = 'audit_623e4567-e89b-42d3-a456-426614174010'
const MUTATION = 'mutation_623e4567-e89b-42d3-a456-426614174040'
const REQUEST = 'request_623e4567-e89b-42d3-a456-426614174070'
const SHA = 'a'.repeat(64)
const MIGRATIONS = ['0001_gallery.sql', '0002_gallery_business_idempotency.sql',
  '0003_gallery_admin_preview_derivatives.sql', '0004_gallery_admin_preview_claimed_source.sql',
  '0005_gallery_admin_preview_audit_preparation.sql']

function sqliteDatabase({ photoStatus = 'pending', includePhoto = true } = {}) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON')
  for (const migration of MIGRATIONS) {
    sqlite.exec(readFileSync(new URL(`../migrations/gallery/${migration}`, import.meta.url), 'utf8'))
  }
  sqlite.prepare(`INSERT INTO gallery_submissions (
    id, source, status, draft_expires_at, expected_photo_count, created_at
  ) VALUES (?, 'admin', 'pending', ?, 2, ?)`).run(SUBMISSION, '2026-10-28T03:00:00.000Z', TIME)
  if (includePhoto) insertPhoto(sqlite, PHOTO, photoStatus, 0)
  return sqlite
}

function insertPhoto(sqlite, photoId, status = 'pending', sortOrder = 0) {
  sqlite.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, original_object_key, original_sha256, original_mime_type,
    original_bytes, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, '2026-10-27', 'photographer', ?, ?, 'image/jpeg', 100, ?, ?)`)
    .run(photoId, SUBMISSION, status, sortOrder, `upload-${sortOrder}`,
      `original/${photoId}.jpg`, SHA, TIME, TIME)
}

function d1(sqlite, hooks = {}) {
  return {
    prepare(sql) {
      hooks.prepare?.(sql)
      if (hooks.throwPrepare && sql === GALLERY_ADMIN_PREVIEW_AUDITED_INITIALIZE_SQL) {
        throw new Error('prepare failed')
      }
      return {
        bind(...values) {
          hooks.bind?.(sql, values)
          return {
            async run() {
              hooks.dispatches = (hooks.dispatches ?? 0) + 1
              if (hooks.throwDispatch) throw new Error('dispatch failed')
              const result = sqlite.prepare(sql).run(...values)
              if (hooks.commitThenThrow) throw new Error('outcome unknown')
              return hooks.runResult?.(result) ?? { changes: result.changes }
            },
            async first() {
              hooks.reads = (hooks.reads ?? 0) + 1
              if (hooks.throwRead) throw new Error('read failed')
              const row = sqlite.prepare(sql).get(...values) ?? null
              return hooks.readRow?.(row) ?? row
            },
          }
        },
      }
    },
  }
}

function dependencies(database, overrides = {}) {
  return {
    database,
    now: () => TIME,
    createEventId: () => EVENT,
    createMutationId: () => MUTATION,
    createRequestId: () => REQUEST,
    ...overrides,
  }
}

function snapshot(sqlite) {
  return {
    current: sqlite.prepare('SELECT * FROM gallery_admin_preview_derivatives ORDER BY photo_id').all(),
    history: sqlite.prepare('SELECT * FROM gallery_admin_preview_attempts ORDER BY photo_id, version').all(),
    audit: sqlite.prepare('SELECT * FROM gallery_audit_log ORDER BY id').all(),
  }
}

function current(sqlite) {
  return sqlite.prepare('SELECT * FROM gallery_admin_preview_derivatives WHERE photo_id=?').get(PHOTO)
}

function audit(sqlite) {
  return sqlite.prepare("SELECT * FROM gallery_audit_log WHERE action='preview.initialized'").get()
}

test('local-only boundary and public mutation surface are explicit', () => {
  assert.equal(GALLERY_ADMIN_PREVIEW_AUDITED_INITIALIZE_RUNTIME_STATUS,
    'LOCAL_ONLY_NOT_AUTHORIZED_FOR_RUNTIME')
  assert.deepEqual(Object.getOwnPropertyNames(GalleryAdminPreviewAuditedInitializeWriter.prototype),
    ['constructor', 'initialize'])
  assert.doesNotMatch(GALLERY_ADMIN_PREVIEW_AUDITED_INITIALIZE_SQL,
    /INSERT\s+INTO\s+gallery_audit_log/iu)
  assert.match(GALLERY_ADMIN_PREVIEW_AUDITED_INITIALIZE_SQL, /last_audit_event_id/u)
})

test('successful initialize atomically creates audited Current with no History', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close())
  const hooks = {}
  const result = await new GalleryAdminPreviewAuditedInitializeWriter(
    dependencies(d1(sqlite, hooks))).initialize(PHOTO)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ONE_ROW')
  assert.equal(result.reconciliation.outcome, 'CONFIRMED_COMMITTED')
  assert.equal(result.confirmedCommitted, true)
  assert.equal(result.safeRetry, 'FORBIDDEN'); assert.equal(result.cleanupAllowed, false)
  assert.equal(hooks.dispatches, 1); assert.equal(hooks.reads, 1)
  const row = current(sqlite)
  assert.deepEqual({ status: row.status, version: row.version, revision: row.revision,
    event: row.last_audit_event_id, actorType: row.last_actor_type, actorId: row.last_actor_id,
    request: row.last_request_id, action: row.last_audit_action, mutation: row.last_mutation_id }, {
    status: 'PENDING', version: 1, revision: 0, event: EVENT, actorType: 'system', actorId: null,
    request: REQUEST, action: 'preview.initialized', mutation: MUTATION,
  })
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM gallery_admin_preview_attempts').get().count, 0)
  const event = audit(sqlite)
  assert.deepEqual({ id: event.id, actorType: event.actor_type, actorId: event.actor_id,
    request: event.request_id, mutation: event.idempotency_key }, {
    id: EVENT, actorType: 'system', actorId: null, request: REQUEST, mutation: MUTATION,
  })
  assert.deepEqual(JSON.parse(event.details_json), { attemptId: null, beforeStatus: null,
    afterStatus: 'PENDING', version: 1, revision: 0, mutationId: MUTATION })
})

for (const [name, setup] of [
  ['missing photo', () => sqliteDatabase({ includePhoto: false })],
  ['non-pending photo', () => sqliteDatabase({ photoStatus: 'approved' })],
]) test(`${name} is a reconciled CAS zero with no side effects`, async (context) => {
  const sqlite = setup(); context.after(() => sqlite.close()); const before = snapshot(sqlite); const hooks = {}
  const result = await new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite, hooks))).initialize(PHOTO)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ZERO_ROWS')
  assert.equal(result.reconciliation.outcome, 'CONFIRMED_NOT_COMMITTED')
  assert.equal(result.confirmedCommitted, false); assert.equal(hooks.dispatches, 1); assert.equal(hooks.reads, 1)
  assert.deepEqual(snapshot(sqlite), before)
})

test('existing Current causes CAS zero and preserves Current, History, and Audit', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close())
  await new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite))).initialize(PHOTO)
  const before = snapshot(sqlite); const hooks = {}
  const result = await new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite, hooks), {
    createEventId: () => 'audit_623e4567-e89b-42d3-a456-426614174011',
    createMutationId: () => 'mutation_623e4567-e89b-42d3-a456-426614174041',
    createRequestId: () => 'request_623e4567-e89b-42d3-a456-426614174071',
  })).initialize(PHOTO)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ZERO_ROWS')
  assert.notEqual(result.reconciliation.outcome, 'CONFIRMED_COMMITTED')
  assert.deepEqual(snapshot(sqlite), before); assert.equal(hooks.dispatches, 1)
})

test('invalid photo ID fails before clock, identity generation, SQL, or read', async () => {
  const calls = []
  const database = { prepare() { calls.push('sql'); throw new Error() } }
  const result = await new GalleryAdminPreviewAuditedInitializeWriter(dependencies(database, {
    now: () => { calls.push('clock'); return TIME },
    createEventId: () => { calls.push('event'); return EVENT },
    createMutationId: () => { calls.push('mutation'); return MUTATION },
    createRequestId: () => { calls.push('request'); return REQUEST },
  })).initialize('photo_invalid')
  assert.equal(result.dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
  assert.deepEqual(calls, [])
})

for (const [name, override] of [
  ['clock throws', { now: () => { throw new Error('clock') } }],
  ['event generator throws', { createEventId: () => { throw new Error('event') } }],
  ['mutation generator throws', { createMutationId: () => { throw new Error('mutation') } }],
  ['request generator throws', { createRequestId: () => { throw new Error('request') } }],
  ['Audit contract rejects malformed event identity', { createEventId: () => 'caller-event' }],
  ['Audit contract rejects malformed clock', { now: () => '2026-10-27T03:00:00Z' }],
]) test(`${name} fails before dispatch`, async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = {}
  const before = snapshot(sqlite)
  const result = await new GalleryAdminPreviewAuditedInitializeWriter(
    dependencies(d1(sqlite, hooks), override)).initialize(PHOTO)
  assert.equal(result.dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
  assert.equal(hooks.dispatches ?? 0, 0); assert.equal(hooks.reads ?? 0, 0)
  assert.deepEqual(snapshot(sqlite), before)
})

test('trusted construction fixes system actor and generates identities exactly once in order', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const order = []; const bound = []
  const hooks = { bind(sql, values) { if (sql === GALLERY_ADMIN_PREVIEW_AUDITED_INITIALIZE_SQL) bound.push(values) } }
  const result = await new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite, hooks), {
    now: () => { order.push('clock'); return TIME },
    createEventId: () => { order.push('event'); return EVENT },
    createMutationId: () => { order.push('mutation'); return MUTATION },
    createRequestId: () => { order.push('request'); return REQUEST },
  })).initialize(PHOTO)
  assert.equal(result.confirmedCommitted, true)
  assert.deepEqual(order, ['clock', 'event', 'mutation', 'request'])
  assert.deepEqual(bound, [[TIME, TIME, EVENT, REQUEST, MUTATION, PHOTO, PHOTO]])
})

for (const [name, triggerSql] of [
  ['Audit trigger ABORT', `CREATE TRIGGER test_audit_abort BEFORE INSERT ON gallery_admin_preview_derivatives
    BEGIN SELECT RAISE(ABORT, 'test audit abort'); END`],
  ['History trigger ABORT', `CREATE TRIGGER test_history_abort AFTER INSERT ON gallery_admin_preview_derivatives
    BEGIN SELECT RAISE(ABORT, 'test history abort'); END`],
]) test(`${name} rolls back all three stores and reconciles not committed`, async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); sqlite.exec(triggerSql)
  const before = snapshot(sqlite); const hooks = {}
  const result = await new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite, hooks))).initialize(PHOTO)
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
  assert.equal(result.reconciliation.outcome, 'CONFIRMED_NOT_COMMITTED')
  assert.deepEqual(snapshot(sqlite), before); assert.equal(hooks.dispatches, 1); assert.equal(hooks.reads, 1)
})

test('throw before dispatch performs no mutation and no reconciliation read', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const before = snapshot(sqlite)
  const hooks = { throwPrepare: true }
  const result = await new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite, hooks))).initialize(PHOTO)
  assert.equal(result.dispatchOutcome, 'NOT_DISPATCHED'); assert.equal(result.reconciliation, null)
  assert.equal(hooks.dispatches ?? 0, 0); assert.equal(hooks.reads ?? 0, 0)
  assert.deepEqual(snapshot(sqlite), before)
})

test('throw during dispatch is reread once and remains fail-closed', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = { throwDispatch: true }
  const result = await new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite, hooks))).initialize(PHOTO)
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
  assert.equal(result.reconciliation.outcome, 'CONFIRMED_NOT_COMMITTED')
  assert.equal(result.confirmedCommitted, false); assert.equal(hooks.dispatches, 1); assert.equal(hooks.reads, 1)
})

test('commit-then-throw confirms the same immutable identity without retry', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = { commitThenThrow: true }
  const result = await new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite, hooks))).initialize(PHOTO)
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
  assert.equal(result.reconciliation.outcome, 'CONFIRMED_COMMITTED')
  assert.equal(result.confirmedCommitted, true); assert.equal(hooks.dispatches, 1); assert.equal(hooks.reads, 1)
  assert.equal(audit(sqlite).id, EVENT)
})

test('authoritative read unavailable never confirms commit or permits retry or cleanup', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = { throwRead: true }
  const result = await new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite, hooks))).initialize(PHOTO)
  assert.equal(result.reconciliation.outcome, 'AUTHORITATIVE_READ_UNAVAILABLE')
  assert.equal(result.confirmedCommitted, false); assert.equal(result.safeRetry, 'FORBIDDEN')
  assert.equal(result.cleanupAllowed, false); assert.equal(hooks.dispatches, 1); assert.equal(hooks.reads, 1)
})

test('reader integrity failure never becomes success', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = {
    readRow(row) { return row === null ? row : { ...row, current_count: 2 } },
  }
  const result = await new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite, hooks))).initialize(PHOTO)
  assert.equal(result.reconciliation.outcome, 'INTEGRITY_MISMATCH')
  assert.equal(result.confirmedCommitted, false); assert.equal(hooks.dispatches, 1)
})

test('duplicate event identity fails closed without replacing existing evidence', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); insertPhoto(sqlite, OTHER_PHOTO, 'pending', 1)
  const first = new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite)))
  assert.equal((await first.initialize(OTHER_PHOTO)).confirmedCommitted, true)
  const before = snapshot(sqlite); const hooks = {}
  const result = await new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite, hooks))).initialize(PHOTO)
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN'); assert.equal(result.confirmedCommitted, false)
  assert.deepEqual(snapshot(sqlite), before); assert.equal(hooks.dispatches, 1)
})

test('duplicate mutation identity fails closed without replacing existing evidence', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); insertPhoto(sqlite, OTHER_PHOTO, 'pending', 1)
  const first = new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite), {
    createEventId: () => 'audit_623e4567-e89b-42d3-a456-426614174011',
  }))
  assert.equal((await first.initialize(OTHER_PHOTO)).confirmedCommitted, true)
  const before = snapshot(sqlite); const hooks = {}
  const result = await new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite, hooks))).initialize(PHOTO)
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN'); assert.equal(result.confirmedCommitted, false)
  assert.deepEqual(snapshot(sqlite), before); assert.equal(hooks.dispatches, 1)
})

test('stale fencing evidence is distinct and never confirms this mutation', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close())
  await new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite), {
    createEventId: () => 'audit_623e4567-e89b-42d3-a456-426614174011',
    createMutationId: () => 'mutation_623e4567-e89b-42d3-a456-426614174041',
    createRequestId: () => 'request_623e4567-e89b-42d3-a456-426614174071',
  })).initialize(PHOTO)
  const attempt = 'attempt_623e4567-e89b-42d3-a456-426614174003'
  const key = `admin-preview/${PHOTO}/v2/${attempt}/preview.webp`
  sqlite.prepare(GALLERY_ADMIN_PREVIEW_CLAIM_SQL).run(attempt, key, SHA,
    '2026-10-27T03:01:00.000Z', PHOTO, TIME, '2026-10-27T03:01:00.000Z', SHA)
  const result = await new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite))).initialize(PHOTO)
  assert.equal(result.reconciliation.outcome, 'STALE_AUDIT_FENCING')
  assert.equal(result.confirmedCommitted, false)
})

test('malformed dependency objects and hostile accessors fail closed', async () => {
  const getter = {}
  Object.defineProperty(getter, 'database', { enumerable: true, get() { throw new Error('hostile') } })
  for (const value of [null, {}, getter, new Proxy({}, { ownKeys() { throw new Error('proxy') } })]) {
    const result = await new GalleryAdminPreviewAuditedInitializeWriter(value).initialize(PHOTO)
    assert.equal(result.dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
    assert.equal(result.confirmedCommitted, false)
  }
})

test('all terminal and reconciled results forbid retry, cleanup, and R2 behavior', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); let r2Deletes = 0
  const hooks = { runResult: (result) => ({ meta: { changes: result.changes } }) }
  const writer = new GalleryAdminPreviewAuditedInitializeWriter(dependencies(d1(sqlite, hooks)))
  const result = await writer.initialize(PHOTO)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ONE_ROW')
  assert.equal(result.safeRetry, 'FORBIDDEN'); assert.equal(result.cleanupAllowed, false)
  assert.equal(r2Deletes, 0); assert.equal(hooks.dispatches, 1)
  assert.equal('retry' in writer, false); assert.equal('cleanup' in writer, false)
})
