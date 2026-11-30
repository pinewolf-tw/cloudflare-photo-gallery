import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import {
  GALLERY_ADMIN_PREVIEW_AUDITED_CLAIM_RUNTIME_STATUS,
  GALLERY_ADMIN_PREVIEW_AUDITED_CLAIM_SQL,
  GalleryAdminPreviewAuditedClaimWriter,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewAuditedClaimWriter.ts'
import { GALLERY_ADMIN_PREVIEW_AUDIT_RECONCILIATION_SQL } from '../gallery-preview/functions/_lib/galleryAdminPreviewAuditReconciliationReader.ts'
import { TrustedGalleryAdminPreviewMutationCommandFactory } from '../gallery-preview/functions/_lib/galleryAdminPreviewMutationCommandFactory.ts'
import { GalleryAdminPreviewRepository } from '../gallery-preview/functions/_lib/galleryAdminPreviewRepository.ts'
import { GALLERY_ADMIN_PREVIEW_CLAIM_SQL } from '../gallery-preview/functions/_lib/galleryAdminPreviewClaimService.ts'

const PHOTO = 'photo_623e4567-e89b-42d3-a456-426614174001'
const OTHER_PHOTO = 'photo_623e4567-e89b-42d3-a456-426614174002'
const SUBMISSION = 'submission_623e4567-e89b-42d3-a456-426614174009'
const ATTEMPT = 'attempt_623e4567-e89b-42d3-a456-426614174003'
const TIME = '2026-10-27T03:00:00.000Z'
const CLAIM_TIME = '2026-10-27T03:01:00.000Z'
const EVENT = 'audit_623e4567-e89b-42d3-a456-426614174010'
const MUTATION = 'mutation_623e4567-e89b-42d3-a456-426614174040'
const REQUEST = 'request_623e4567-e89b-42d3-a456-426614174070'
const SHA = 'a'.repeat(64)
const OTHER_SHA = 'b'.repeat(64)
const KEY = `admin-preview/${PHOTO}/v2/${ATTEMPT}/preview.webp`
const MIGRATIONS = ['0001_gallery.sql', '0002_gallery_business_idempotency.sql',
  '0003_gallery_admin_preview_derivatives.sql', '0004_gallery_admin_preview_claimed_source.sql',
  '0005_gallery_admin_preview_audit_preparation.sql']

function sqliteDatabase({ current = true, photoStatus = 'pending' } = {}) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON')
  for (const migration of MIGRATIONS) {
    sqlite.exec(readFileSync(new URL(`../migrations/gallery/${migration}`, import.meta.url), 'utf8'))
  }
  sqlite.prepare(`INSERT INTO gallery_submissions (
    id, source, status, draft_expires_at, expected_photo_count, created_at
  ) VALUES (?, 'admin', 'pending', ?, 2, ?)`).run(SUBMISSION, '2026-10-28T03:00:00.000Z', TIME)
  insertPhoto(sqlite, PHOTO, photoStatus, 0)
  if (current) sqlite.prepare(`INSERT INTO gallery_admin_preview_derivatives (
    photo_id, version, status, revision, created_at, updated_at
  ) VALUES (?, 1, 'PENDING', 0, ?, ?)`).run(PHOTO, TIME, TIME)
  return sqlite
}

function insertPhoto(sqlite, photoId, status, sortOrder) {
  sqlite.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, original_object_key, original_sha256, original_mime_type,
    original_bytes, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, '2026-10-27', 'photographer', ?, ?, 'image/jpeg', 100, ?, ?)`).run(
    photoId, SUBMISSION, status, sortOrder, `upload-${sortOrder}`,
    `original/${photoId}.jpg`, SHA, TIME, TIME)
}

function d1(sqlite, hooks = {}) {
  return {
    prepare(sql) {
      hooks.prepare?.(sql)
      if (hooks.throwPrepare && sql === GALLERY_ADMIN_PREVIEW_AUDITED_CLAIM_SQL) throw new Error('prepare')
      return {
        bind(...values) {
          hooks.bind?.(sql, values)
          return {
            async run() {
              hooks.dispatches = (hooks.dispatches ?? 0) + 1
              hooks.beforeRun?.(sqlite)
              if (hooks.throwDispatch) throw new Error('dispatch')
              const result = sqlite.prepare(sql).run(...values)
              if (hooks.commitThenThrow) throw new Error('commit then throw')
              return hooks.runResult?.(result) ?? { changes: result.changes }
            },
            async first() {
              if (sql === GALLERY_ADMIN_PREVIEW_AUDIT_RECONCILIATION_SQL) {
                hooks.reconciliationReads = (hooks.reconciliationReads ?? 0) + 1
                hooks.beforeReconciliationRead?.(sqlite, hooks.reconciliationReads)
                if (hooks.throwPreRead && hooks.reconciliationReads === 1) throw new Error('pre-read')
                if (hooks.throwPostRead && hooks.reconciliationReads === 2) throw new Error('post-read')
              }
              const row = sqlite.prepare(sql).get(...values) ?? null
              return hooks.readRow?.(sql, row, hooks.reconciliationReads ?? 0) ?? row
            },
          }
        },
      }
    },
  }
}

function setup(sqlite, hooks = {}, overrides = {}) {
  const database = d1(sqlite, hooks)
  const repository = new GalleryAdminPreviewRepository(database)
  const commandFactory = new TrustedGalleryAdminPreviewMutationCommandFactory({
    reader: repository,
    now: () => CLAIM_TIME,
    createAttemptId: () => ATTEMPT,
  })
  return new GalleryAdminPreviewAuditedClaimWriter({
    database,
    commandFactory,
    createEventId: () => EVENT,
    createMutationId: () => MUTATION,
    createRequestId: () => REQUEST,
    ...overrides,
  })
}

function snapshot(sqlite) {
  return {
    current: sqlite.prepare('SELECT * FROM gallery_admin_preview_derivatives ORDER BY photo_id').all(),
    history: sqlite.prepare('SELECT * FROM gallery_admin_preview_attempts ORDER BY photo_id, version').all(),
    audit: sqlite.prepare('SELECT * FROM gallery_audit_log ORDER BY id').all(),
  }
}

test('local-only writer exposes claim only and fixed SQL never inserts Audit or History', () => {
  assert.equal(GALLERY_ADMIN_PREVIEW_AUDITED_CLAIM_RUNTIME_STATUS,
    'LOCAL_ONLY_NOT_AUTHORIZED_FOR_RUNTIME')
  assert.deepEqual(Object.getOwnPropertyNames(GalleryAdminPreviewAuditedClaimWriter.prototype),
    ['constructor', 'claim'])
  assert.doesNotMatch(GALLERY_ADMIN_PREVIEW_AUDITED_CLAIM_SQL, /INSERT\s+INTO/iu)
  assert.match(GALLERY_ADMIN_PREVIEW_AUDITED_CLAIM_SQL, /last_audit_event_id/u)
})

test('trusted Claim command factory supplies the immutable attempt identity', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close())
  const database = d1(sqlite)
  const factory = new TrustedGalleryAdminPreviewMutationCommandFactory({
    reader: new GalleryAdminPreviewRepository(database), now: () => CLAIM_TIME,
    createAttemptId: () => ATTEMPT,
  })
  assert.deepEqual({ ...await factory.createClaim(PHOTO) }, {
    photoId: PHOTO, expectedCreatedAt: TIME, attemptId: ATTEMPT,
    exactObjectKey: KEY, claimedSourceSha256: SHA, updatedAt: CLAIM_TIME,
  })
})

test('successful audited Claim atomically creates matching Current History and Audit', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = {}
  const result = await setup(sqlite, hooks).claim(PHOTO)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ONE_ROW')
  assert.equal(result.reconciliation.outcome, 'CONFIRMED_COMMITTED')
  assert.equal(result.confirmedCommitted, true)
  assert.equal(result.safeRetry, 'FORBIDDEN'); assert.equal(result.cleanupAllowed, false)
  assert.equal(hooks.dispatches, 1); assert.equal(hooks.reconciliationReads, 2)
  const current = sqlite.prepare('SELECT * FROM gallery_admin_preview_derivatives').get()
  const history = sqlite.prepare('SELECT * FROM gallery_admin_preview_attempts').get()
  const audit = sqlite.prepare("SELECT * FROM gallery_audit_log WHERE action='preview.processing_claimed'").get()
  assert.deepEqual({ status: current.status, version: current.version, revision: current.revision,
    attempt: current.attempt_id, key: current.object_key, claimed: current.claimed_source_sha256,
    event: current.last_audit_event_id, actorType: current.last_actor_type,
    actorId: current.last_actor_id, request: current.last_request_id,
    action: current.last_audit_action, mutation: current.last_mutation_id }, {
    status: 'PROCESSING', version: 2, revision: 1, attempt: ATTEMPT, key: KEY, claimed: SHA,
    event: EVENT, actorType: 'system', actorId: null, request: REQUEST,
    action: 'preview.processing_claimed', mutation: MUTATION,
  })
  assert.deepEqual({ attempt: history.attempt_id, key: history.exact_object_key,
    status: history.attempt_status, claimed: history.claimed_source_sha256 },
  { attempt: ATTEMPT, key: KEY, status: 'PROCESSING', claimed: SHA })
  assert.deepEqual({ id: audit.id, actorType: audit.actor_type, actorId: audit.actor_id,
    request: audit.request_id, mutation: audit.idempotency_key },
  { id: EVENT, actorType: 'system', actorId: null, request: REQUEST, mutation: MUTATION })
  assert.deepEqual(JSON.parse(audit.details_json), { attemptId: ATTEMPT, beforeStatus: 'PENDING',
    afterStatus: 'PROCESSING', version: 2, revision: 1, mutationId: MUTATION })
})

for (const [name, alter] of [
  ['missing Current', null],
  ['wrong Current status', (db) => db.prepare("UPDATE gallery_admin_preview_derivatives SET status='RETIRED', revision=1").run()],
  ['Photo not pending', (db) => db.prepare("UPDATE gallery_photos SET status='approved'").run()],
]) test(`${name} fails before audited dispatch`, async (context) => {
  const sqlite = sqliteDatabase({ current: name !== 'missing Current' }); context.after(() => sqlite.close())
  alter?.(sqlite)
  const before = snapshot(sqlite); const hooks = {}
  const result = await setup(sqlite, hooks).claim(PHOTO)
  assert.equal(result.confirmedCommitted, false); assert.equal(hooks.dispatches ?? 0, 0)
  assert.deepEqual(snapshot(sqlite), before)
})

test('original SHA changed after trusted command creation produces CAS zero', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = {}
  const database = d1(sqlite, hooks)
  const delegate = new TrustedGalleryAdminPreviewMutationCommandFactory({
    reader: new GalleryAdminPreviewRepository(database), now: () => CLAIM_TIME,
    createAttemptId: () => ATTEMPT,
  })
  const commandFactory = {
    async createClaim(photoId) {
      const command = await delegate.createClaim(photoId)
      sqlite.prepare('UPDATE gallery_photos SET original_sha256=? WHERE id=?').run(OTHER_SHA, PHOTO)
      return command
    },
  }
  const writer = new GalleryAdminPreviewAuditedClaimWriter({ database, commandFactory,
    createEventId: () => EVENT, createMutationId: () => MUTATION,
    createRequestId: () => REQUEST })
  const result = await writer.claim(PHOTO)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ZERO_ROWS')
  assert.equal(result.reconciliation.outcome, 'CONFIRMED_NOT_COMMITTED')
  assert.equal(result.confirmedCommitted, false)
})

test('invalid photo ID fails before command factory identity generation SQL or read', async () => {
  const calls = []
  const commandFactory = { async createClaim() { calls.push('factory'); throw new Error() } }
  const database = { prepare() { calls.push('sql'); throw new Error() } }
  const writer = new GalleryAdminPreviewAuditedClaimWriter({ database, commandFactory,
    createEventId: () => { calls.push('event'); return EVENT },
    createMutationId: () => { calls.push('mutation'); return MUTATION },
    createRequestId: () => { calls.push('request'); return REQUEST } })
  assert.equal((await writer.claim('photo_invalid')).dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
  assert.deepEqual(calls, [])
})

for (const [name, override] of [
  ['event generator failure', { createEventId: () => { throw new Error() } }],
  ['mutation generator failure', { createMutationId: () => { throw new Error() } }],
  ['request generator failure', { createRequestId: () => { throw new Error() } }],
  ['Audit Contract failure', { createEventId: () => 'caller-event' }],
]) test(`${name} prevents dispatch`, async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const before = snapshot(sqlite); const hooks = {}
  const result = await setup(sqlite, hooks, override).claim(PHOTO)
  assert.equal(result.dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
  assert.equal(hooks.dispatches ?? 0, 0); assert.deepEqual(snapshot(sqlite), before)
})

test('trusted Claim clock failure prevents identities pre-read and dispatch', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = {}
  const database = d1(sqlite, hooks)
  const commandFactory = new TrustedGalleryAdminPreviewMutationCommandFactory({
    reader: new GalleryAdminPreviewRepository(database),
    now: () => { throw new Error('clock') }, createAttemptId: () => ATTEMPT,
  })
  const writer = new GalleryAdminPreviewAuditedClaimWriter({ database, commandFactory,
    createEventId: () => EVENT, createMutationId: () => MUTATION,
    createRequestId: () => REQUEST })
  assert.equal((await writer.claim(PHOTO)).dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
  assert.equal(hooks.dispatches ?? 0, 0); assert.equal(hooks.reconciliationReads ?? 0, 0)
})

test('wrong revision version or existing History is rejected by the trusted factory', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close())
  sqlite.prepare(GALLERY_ADMIN_PREVIEW_CLAIM_SQL).run(
    ATTEMPT, KEY, SHA, CLAIM_TIME, PHOTO, TIME, CLAIM_TIME, SHA)
  const before = snapshot(sqlite); const hooks = {}
  const result = await setup(sqlite, hooks).claim(PHOTO)
  assert.equal(result.dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
  assert.equal(hooks.dispatches ?? 0, 0); assert.deepEqual(snapshot(sqlite), before)
})

for (const [name, sql] of [
  ['Audit Trigger ABORT', `CREATE TRIGGER test_audit_abort BEFORE INSERT ON gallery_audit_log
    WHEN NEW.action='preview.processing_claimed' BEGIN SELECT RAISE(ABORT, 'audit'); END`],
  ['History Trigger ABORT', `CREATE TRIGGER test_history_abort BEFORE INSERT ON gallery_admin_preview_attempts
    BEGIN SELECT RAISE(ABORT, 'history'); END`],
]) test(`${name} rolls back Current History and Audit`, async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); sqlite.exec(sql)
  const before = snapshot(sqlite); const hooks = {}
  const result = await setup(sqlite, hooks).claim(PHOTO)
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
  assert.equal(result.reconciliation.outcome, 'CONFIRMED_NOT_COMMITTED')
  assert.deepEqual(snapshot(sqlite), before); assert.equal(hooks.dispatches, 1)
})

test('commit-then-throw confirms only through a fresh authoritative post-read', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = { commitThenThrow: true }
  const result = await setup(sqlite, hooks).claim(PHOTO)
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
  assert.equal(result.confirmedCommitted, true); assert.equal(hooks.dispatches, 1)
  assert.equal(hooks.reconciliationReads, 2)
})

test('throw during dispatch is not committed and is never retried', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = { throwDispatch: true }
  const result = await setup(sqlite, hooks).claim(PHOTO)
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
  assert.equal(result.reconciliation.outcome, 'CONFIRMED_NOT_COMMITTED')
  assert.equal(result.confirmedCommitted, false); assert.equal(hooks.dispatches, 1)
})

test('throw before dispatch performs no mutation and no post-dispatch read', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const before = snapshot(sqlite)
  const hooks = { throwPrepare: true }
  const result = await setup(sqlite, hooks).claim(PHOTO)
  assert.equal(result.dispatchOutcome, 'NOT_DISPATCHED'); assert.equal(result.reconciliation, null)
  assert.equal(hooks.dispatches ?? 0, 0); assert.equal(hooks.reconciliationReads, 1)
  assert.deepEqual(snapshot(sqlite), before)
})

test('pre-read failure prevents dispatch', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = { throwPreRead: true }
  const result = await setup(sqlite, hooks).claim(PHOTO)
  assert.equal(result.dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
  assert.equal(hooks.dispatches ?? 0, 0); assert.equal(hooks.reconciliationReads, 1)
})

test('post-read failure never produces false confirmed committed', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = { throwPostRead: true }
  const result = await setup(sqlite, hooks).claim(PHOTO)
  assert.equal(result.reconciliation.outcome, 'AUTHORITATIVE_READ_UNAVAILABLE')
  assert.equal(result.confirmedCommitted, false); assert.equal(hooks.dispatches, 1)
})

test('post-read integrity mismatch never produces false confirmed committed', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = {
    readRow(sql, row, count) {
      return sql === GALLERY_ADMIN_PREVIEW_AUDIT_RECONCILIATION_SQL && count === 2
        ? { ...row, current_count: 2 }
        : row
    },
  }
  const result = await setup(sqlite, hooks).claim(PHOTO)
  assert.equal(result.reconciliation.outcome, 'INTEGRITY_MISMATCH')
  assert.equal(result.confirmedCommitted, false); assert.equal(hooks.dispatches, 1)
})

test('concurrent mutation between pre-read and UPDATE yields CAS zero with no Claim side effects', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = {
    beforeRun(db) { db.prepare("UPDATE gallery_photos SET status='approved' WHERE id=?").run(PHOTO) },
  }
  const result = await setup(sqlite, hooks).claim(PHOTO)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ZERO_ROWS')
  assert.equal(result.reconciliation.outcome, 'CONFIRMED_NOT_COMMITTED')
  assert.equal(sqlite.prepare('SELECT count(*) count FROM gallery_admin_preview_attempts').get().count, 0)
  assert.equal(sqlite.prepare("SELECT count(*) count FROM gallery_audit_log WHERE action='preview.processing_claimed'").get().count, 0)
})

test('legacy unaudited later transition is stale fencing and cannot confirm Claim', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = {
    beforeReconciliationRead(db, count) {
      if (count === 2) db.prepare(`UPDATE gallery_admin_preview_derivatives
        SET status='FAILED', error_code='PROCESSING_FAILED', revision=2,
            updated_at='2026-10-27T03:02:00.000Z'
        WHERE photo_id=? AND status='PROCESSING'`).run(PHOTO)
    },
  }
  const result = await setup(sqlite, hooks).claim(PHOTO)
  assert.equal(result.reconciliation.outcome, 'STALE_AUDIT_FENCING')
  assert.equal(result.confirmedCommitted, false)
})

test('legal later audited FAILED transition preserves Claim confirmation through the chain', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const laterMutation =
    'mutation_623e4567-e89b-42d3-a456-426614174041'
  const hooks = {
    beforeReconciliationRead(db, count) {
      if (count === 2) db.prepare(`UPDATE gallery_admin_preview_derivatives
        SET status='FAILED', error_code='PROCESSING_FAILED', revision=2,
            updated_at='2026-10-27T03:02:00.000Z',
            last_audit_event_id='audit_623e4567-e89b-42d3-a456-426614174011',
            last_actor_type='system', last_actor_id=NULL,
            last_request_id='request_623e4567-e89b-42d3-a456-426614174071',
            last_audit_action='preview.processing_failed', last_mutation_id=?
        WHERE photo_id=? AND status='PROCESSING'`).run(laterMutation, PHOTO)
    },
  }
  const result = await setup(sqlite, hooks).claim(PHOTO)
  assert.equal(result.reconciliation.outcome, 'CONFIRMED_COMMITTED')
  assert.equal(result.confirmedCommitted, true)
})

test('pre-read evidence inconsistent with Claim identity prevents dispatch', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = {
    readRow(sql, row, count) {
      if (sql === GALLERY_ADMIN_PREVIEW_AUDIT_RECONCILIATION_SQL && count === 1) {
        return { ...row, current_json: row.current_json.replace(TIME, '2026-10-27T02:59:00.000Z') }
      }
      return row
    },
  }
  const result = await setup(sqlite, hooks).claim(PHOTO)
  assert.equal(result.dispatchOutcome, 'INPUT_INTEGRITY_FAILURE'); assert.equal(hooks.dispatches ?? 0, 0)
})

for (const [name, column, value] of [
  ['duplicate event ID', 'id', EVENT],
  ['duplicate mutation ID', 'idempotency_key', MUTATION],
]) test(`${name} aborts without replacing evidence`, async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); insertPhoto(sqlite, OTHER_PHOTO, 'pending', 1)
  sqlite.prepare(`INSERT INTO gallery_audit_log (
    id, actor_type, action, photo_id, request_id, idempotency_key, details_json, created_at
  ) VALUES (?, 'system', 'preview.initialized', ?, ?, ?, ?, ?)`)
    .run(column === 'id' ? value : 'audit_623e4567-e89b-42d3-a456-426614174011',
      OTHER_PHOTO, 'request_623e4567-e89b-42d3-a456-426614174071',
      column === 'idempotency_key' ? value : 'mutation_623e4567-e89b-42d3-a456-426614174041',
      JSON.stringify({ attemptId: null, beforeStatus: null, afterStatus: 'PENDING', version: 1,
        revision: 0, mutationId: column === 'idempotency_key' ? value : 'mutation_623e4567-e89b-42d3-a456-426614174041' }), TIME)
  const before = snapshot(sqlite); const result = await setup(sqlite).claim(PHOTO)
  assert.equal(result.confirmedCommitted, false); assert.deepEqual(snapshot(sqlite), before)
})

test('duplicate attempt ID aborts atomically', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); insertPhoto(sqlite, OTHER_PHOTO, 'pending', 1)
  sqlite.prepare(`INSERT INTO gallery_admin_preview_derivatives (
    photo_id, version, status, revision, created_at, updated_at
  ) VALUES (?, 1, 'PENDING', 0, ?, ?)`).run(OTHER_PHOTO, TIME, TIME)
  sqlite.prepare(GALLERY_ADMIN_PREVIEW_CLAIM_SQL).run(
    ATTEMPT, `admin-preview/${OTHER_PHOTO}/v2/${ATTEMPT}/preview.webp`, SHA,
    CLAIM_TIME, OTHER_PHOTO, TIME, CLAIM_TIME, SHA)
  const before = snapshot(sqlite); const result = await setup(sqlite).claim(PHOTO)
  assert.equal(result.confirmedCommitted, false); assert.deepEqual(snapshot(sqlite), before)
})

test('hostile dependencies fail closed without dispatch', async () => {
  const getter = {}
  Object.defineProperty(getter, 'database', { enumerable: true, get() { throw new Error('hostile') } })
  for (const value of [null, {}, getter, new Proxy({}, { ownKeys() { throw new Error('proxy') } })]) {
    const result = await new GalleryAdminPreviewAuditedClaimWriter(value).claim(PHOTO)
    assert.equal(result.dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
  }
})

test('all outcomes prohibit retry cleanup R2 delete and additional mutations', async (context) => {
  const sqlite = sqliteDatabase(); context.after(() => sqlite.close()); const hooks = {
    runResult: (result) => ({ meta: { changes: result.changes } }),
  }
  const writer = setup(sqlite, hooks); const result = await writer.claim(PHOTO)
  assert.equal(result.safeRetry, 'FORBIDDEN'); assert.equal(result.cleanupAllowed, false)
  assert.equal(hooks.dispatches, 1); assert.equal('retry' in writer, false)
  assert.equal('cleanup' in writer, false); assert.equal('delete' in writer, false)
})
