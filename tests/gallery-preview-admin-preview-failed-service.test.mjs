import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import {
  GALLERY_ADMIN_PREVIEW_FAILED_SQL,
  SealedGalleryAdminPreviewFailedService,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewFailedService.ts'
import {
  GalleryAdminPreviewMutationCommandFactoryError,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewMutationCommandFactory.ts'
import { GalleryAdminPreviewRepository } from '../gallery-preview/functions/_lib/galleryAdminPreviewRepository.ts'
import {
  TrustedGalleryAdminPreviewReconciliationOrchestrator,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewReconciliationOrchestrator.ts'

const SUBMISSION_ID = 'submission_123e4567-e89b-42d3-a456-426614174000'
const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174002'
const OTHER_ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174003'
const CREATED_AT = '2026-10-25T00:00:00.000Z'
const CLAIMED_AT = '2026-10-25T00:01:00.000Z'
const FAILED_AT = '2026-10-25T00:02:00.000Z'
const SHA256 = 'a'.repeat(64)
const OBJECT_KEY = `admin-preview/${PHOTO_ID}/v2/${ATTEMPT_ID}/preview.webp`

const migrations = await Promise.all([
  '0001_gallery.sql',
  '0003_gallery_admin_preview_derivatives.sql',
  '0004_gallery_admin_preview_claimed_source.sql',
].map((name) => readFile(new URL(`../migrations/gallery/${name}`, import.meta.url), 'utf8')))

function command(overrides = {}) {
  return {
    photoId: PHOTO_ID,
    expectedCreatedAt: CREATED_AT,
    attemptCreatedAt: CLAIMED_AT,
    attemptId: ATTEMPT_ID,
    exactObjectKey: OBJECT_KEY,
    errorCode: 'PROCESSING_FAILED',
    updatedAt: FAILED_AT,
    ...overrides,
  }
}

function processingState(overrides = {}) {
  const attemptId = overrides.attemptId ?? ATTEMPT_ID
  const objectKey = overrides.objectKey
    ?? `admin-preview/${PHOTO_ID}/v2/${attemptId}/preview.webp`
  return {
    revision: 1,
    preview: {
      photoId: PHOTO_ID, photoStatus: 'pending', status: 'PROCESSING', version: 2,
      attemptId, objectKey, mimeType: null, byteLength: null, width: null, height: null,
      sourceSha256: null, claimedSourceSha256: SHA256, errorCode: null,
      createdAt: CREATED_AT, updatedAt: CLAIMED_AT, completedAt: null,
    },
    history: {
      photoId: PHOTO_ID, version: 2, attemptId, exactObjectKey: objectKey,
      attemptStatus: 'PROCESSING', sourceSha256: null, claimedSourceSha256: SHA256,
      putOutcome: 'UNKNOWN', createdAt: overrides.historyCreatedAt ?? CLAIMED_AT,
      updatedAt: overrides.historyCreatedAt ?? CLAIMED_AT, completedAt: null,
    },
  }
}

function failedState() {
  const state = processingState()
  return {
    revision: 2,
    preview: { ...state.preview, status: 'FAILED', errorCode: 'PROCESSING_FAILED',
      updatedAt: FAILED_AT },
    history: { ...state.history, attemptStatus: 'FAILED', updatedAt: FAILED_AT },
  }
}

class StateReader {
  constructor() {
    this.current = processingState()
    this.photoStatus = 'pending'
  }

  async getCurrentPreviewState() {
    return { kind: 'FOUND', photoStatus: this.photoStatus, current: this.current }
  }
}

class FakeRunner {
  constructor(reader, behavior = 'ONE') {
    this.reader = reader
    this.behavior = behavior
    this.prepareCalls = []
    this.dispatchCalls = 0
  }

  prepare(sql, parameters) {
    this.prepareCalls.push({ sql, parameters })
    if (this.behavior === 'PREPARE_THROW') throw new Error('prepare failed')
    return { dispatch: async () => {
      this.dispatchCalls += 1
      if (this.behavior === 'THROW') throw new Error('write outcome unknown')
      if (this.behavior === 'COMMIT_THEN_THROW') {
        this.reader.current = failedState()
        throw new Error('response failed after commit')
      }
      if (this.behavior === 'ONE') {
        this.reader.current = failedState()
        return { changes: 1 }
      }
      if (this.behavior === 'ZERO') return { changes: 0 }
      if (this.behavior === 'MALFORMED') return { changes: '1' }
      return { changes: 2 }
    } }
  }
}

function service(options = {}) {
  const reader = options.reader ?? new StateReader()
  const statementRunner = options.statementRunner ?? new FakeRunner(reader)
  return {
    reader,
    statementRunner,
    instance: new SealedGalleryAdminPreviewFailedService({
      commandFactory: options.commandFactory ?? { createFailed: async () => command() },
      statementRunner,
      reconciliationOrchestrator: options.reconciliationOrchestrator
        ?? new TrustedGalleryAdminPreviewReconciliationOrchestrator(reader),
    }),
  }
}

test('valid FAILED uses fixed SQL, exact parameters, and one dispatch', async () => {
  const value = service()
  const result = await value.instance.failed(PHOTO_ID)
  assert.deepEqual(result, {
    dispatchOutcome: 'RESOLVED_ONE_ROW',
    reconciliation: { decision: 'CONFIRMED_COMMITTED', safeRetry: 'FORBIDDEN' },
    mayContinueProcessing: true, safeRetry: 'FORBIDDEN', cleanupAllowed: false,
  })
  assert.equal(value.statementRunner.dispatchCalls, 1)
  assert.equal(value.statementRunner.prepareCalls[0].sql, GALLERY_ADMIN_PREVIEW_FAILED_SQL)
  assert.deepEqual(value.statementRunner.prepareCalls[0].parameters, [
    'PROCESSING_FAILED', FAILED_AT, PHOTO_ID, CREATED_AT, FAILED_AT,
    ATTEMPT_ID, OBJECT_KEY, CLAIMED_AT,
  ])
  assert.equal(GALLERY_ADMIN_PREVIEW_FAILED_SQL.includes(PHOTO_ID), false)
})

test('a pre-publication failure cannot close a different attempt', async () => {
  const value = service()
  const result = await value.instance.failed(PHOTO_ID, 'attempt_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
  assert.equal(result.dispatchOutcome, 'NOT_DISPATCHED')
  assert.equal(value.statementRunner.prepareCalls.length, 0)
  assert.equal(value.statementRunner.dispatchCalls, 0)
})

test('invalid photo and non-allowlisted error code fail before dispatch', async () => {
  let factoryCalls = 0
  const first = service({ commandFactory: { createFailed: async () => { factoryCalls += 1 } } })
  assert.equal((await first.instance.failed('bad')).dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
  assert.equal(factoryCalls, 0)
  const second = service({ commandFactory: {
    createFailed: async () => command({ errorCode: 'CALLER_SUPPLIED' }),
  } })
  assert.equal((await second.instance.failed(PHOTO_ID)).dispatchOutcome,
    'INPUT_INTEGRITY_FAILURE')
  assert.equal(second.statementRunner.dispatchCalls, 0)
})

for (const kind of ['NOT_ELIGIBLE', 'READ_UNAVAILABLE', 'DATA_INTEGRITY_FAILURE']) {
  test(`factory ${kind} fails before dispatch`, async () => {
    const value = service({ commandFactory: { createFailed: async () => {
      throw new GalleryAdminPreviewMutationCommandFactoryError(kind)
    } } })
    const result = await value.instance.failed(PHOTO_ID)
    assert.equal(result.dispatchOutcome,
      kind === 'DATA_INTEGRITY_FAILURE' ? 'INPUT_INTEGRITY_FAILURE' : 'NOT_DISPATCHED')
    assert.equal(result.reconciliation, null)
    assert.equal(value.statementRunner.dispatchCalls, 0)
  })
}

test('prepare failure is not dispatched or reconciled', async () => {
  let reconciliationCalls = 0
  const reader = new StateReader()
  const runner = new FakeRunner(reader, 'PREPARE_THROW')
  const value = service({ reader, statementRunner: runner, reconciliationOrchestrator: {
    reconcileFailed: async () => { reconciliationCalls += 1 },
  } })
  assert.equal((await value.instance.failed(PHOTO_ID)).dispatchOutcome, 'NOT_DISPATCHED')
  assert.equal(runner.dispatchCalls, 0)
  assert.equal(reconciliationCalls, 0)
})

for (const behavior of ['ZERO', 'THROW', 'MALFORMED', 'TWO']) {
  test(`${behavior} dispatch reconciles fail closed without retry`, async () => {
    const reader = new StateReader()
    const runner = new FakeRunner(reader, behavior)
    const result = await service({ reader, statementRunner: runner }).instance.failed(PHOTO_ID)
    assert.equal(result.dispatchOutcome, behavior === 'ZERO'
      ? 'RESOLVED_ZERO_ROWS' : 'OUTCOME_UNKNOWN')
    assert.equal(result.reconciliation.decision, 'STILL_AMBIGUOUS')
    assert.equal(result.mayContinueProcessing, false)
    assert.equal(result.safeRetry, 'FORBIDDEN')
    assert.equal(result.cleanupAllowed, false)
    assert.equal(runner.dispatchCalls, 1)
  })
}

test('commit then throw continues only after authoritative reconciliation', async () => {
  const reader = new StateReader()
  const result = await service({
    reader, statementRunner: new FakeRunner(reader, 'COMMIT_THEN_THROW'),
  }).instance.failed(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
  assert.equal(result.reconciliation.decision, 'CONFIRMED_COMMITTED')
  assert.equal(result.mayContinueProcessing, true)
  assert.equal(result.safeRetry, 'FORBIDDEN')
})

test('same immutable snapshot supplies SQL and reconciliation', async () => {
  const source = command()
  let reconciled
  const reader = new StateReader()
  const runner = new FakeRunner(reader)
  const originalPrepare = runner.prepare.bind(runner)
  runner.prepare = (sql, parameters) => {
    source.attemptId = OTHER_ATTEMPT_ID
    source.errorCode = 'MUTATED'
    return originalPrepare(sql, parameters)
  }
  const value = service({
    reader, statementRunner: runner,
    commandFactory: { createFailed: async () => source },
    reconciliationOrchestrator: { reconcileFailed: async (snapshot) => {
      reconciled = snapshot
      return { decision: 'CONFIRMED_COMMITTED', safeRetry: 'FORBIDDEN' }
    } },
  })
  await value.instance.failed(PHOTO_ID)
  assert.equal(runner.prepareCalls[0].parameters[0], 'PROCESSING_FAILED')
  assert.equal(runner.prepareCalls[0].parameters[5], ATTEMPT_ID)
  assert.equal(reconciled.attemptId, ATTEMPT_ID)
  assert.equal(reconciled.errorCode, 'PROCESSING_FAILED')
  assert.equal(Object.isFrozen(reconciled), true)
})

test('malformed reconciliation and read unavailable cannot authorize continuation', async () => {
  const malformed = await service({ reconciliationOrchestrator: {
    reconcileFailed: async () => ({ decision: 'CONFIRMED_COMMITTED', safeRetry: 'ALLOWED' }),
  } }).instance.failed(PHOTO_ID)
  assert.equal(malformed.reconciliation.decision, 'DATA_INTEGRITY_FAILURE')
  assert.equal(malformed.mayContinueProcessing, false)
  const reader = new StateReader()
  reader.getCurrentPreviewState = async () => { throw new Error('unavailable') }
  const unavailable = await service({ reader }).instance.failed(PHOTO_ID)
  assert.equal(unavailable.reconciliation.decision, 'STILL_AMBIGUOUS')
  assert.equal(unavailable.mayContinueProcessing, false)
})

class SQLiteStatement {
  constructor(database, sql, values = []) {
    this.database = database
    this.sql = sql
    this.values = values
  }
  bind(...values) { return new SQLiteStatement(this.database, this.sql, values) }
  async first() { return this.database.prepare(this.sql).get(...this.values) ?? null }
}

class SQLiteD1 {
  constructor(database) { this.database = database }
  prepare(sql) { return new SQLiteStatement(this.database, sql) }
}

class SQLiteRunner {
  constructor(database, mode = 'NORMAL') {
    this.database = database
    this.mode = mode
    this.dispatchCalls = 0
  }
  prepare(sql, parameters) {
    return { dispatch: async () => {
      this.dispatchCalls += 1
      const result = this.database.prepare(sql).run(...parameters)
      if (this.mode === 'COMMIT_THEN_THROW') throw new Error('response failed after commit')
      return { changes: Number(result.changes) }
    } }
  }
}

async function sqliteFixture() {
  const database = new DatabaseSync(':memory:')
  database.exec('PRAGMA foreign_keys = ON')
  for (const migration of migrations) database.exec(migration)
  database.prepare(`INSERT INTO gallery_submissions
    (id, source, status, draft_expires_at, expected_photo_count, created_at)
    VALUES (?, 'admin', 'pending', ?, 1, ?)`).run(
    SUBMISSION_ID, '2026-10-26T00:00:00.000Z', CREATED_AT,
  )
  database.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, original_object_key, original_sha256, original_mime_type,
    original_bytes, rejected_at, purge_after, created_at, updated_at
  ) VALUES (?, ?, 'pending', 0, 'upload-1', '2026-10-25', 'Photographer',
    ?, ?, 'image/jpeg', 1024, NULL, NULL, ?, ?)`).run(
    PHOTO_ID, SUBMISSION_ID, `originals/${PHOTO_ID}.jpg`, SHA256, CREATED_AT, CREATED_AT,
  )
  database.prepare(`INSERT INTO gallery_admin_preview_derivatives
    (photo_id, version, status, revision, created_at, updated_at)
    VALUES (?, 1, 'PENDING', 0, ?, ?)`).run(PHOTO_ID, CREATED_AT, CREATED_AT)
  database.prepare(`UPDATE gallery_admin_preview_derivatives
    SET status = 'PROCESSING', version = 2, attempt_id = ?, object_key = ?,
        claimed_source_sha256 = ?, revision = 1, updated_at = ?
    WHERE photo_id = ?`).run(ATTEMPT_ID, OBJECT_KEY, SHA256, CLAIMED_AT, PHOTO_ID)
  const repository = new GalleryAdminPreviewRepository(new SQLiteD1(database))
  return { database, repository }
}

function sqliteService(value, mode = 'NORMAL', supplied = command()) {
  const runner = new SQLiteRunner(value.database, mode)
  return { runner, instance: new SealedGalleryAdminPreviewFailedService({
    commandFactory: { createFailed: async () => supplied },
    statementRunner: runner,
    reconciliationOrchestrator:
      new TrustedGalleryAdminPreviewReconciliationOrchestrator(value.repository),
  }) }
}

test('real SQLite PROCESSING to FAILED synchronizes Current and History', async (context) => {
  const value = await sqliteFixture(); context.after(() => value.database.close())
  const result = await sqliteService(value).instance.failed(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ONE_ROW')
  assert.equal(result.reconciliation.decision, 'CONFIRMED_COMMITTED')
  const read = await value.repository.getCurrentPreviewState(PHOTO_ID)
  assert.equal(read.current.preview.status, 'FAILED')
  assert.equal(read.current.revision, 2)
  assert.equal(read.current.preview.errorCode, 'PROCESSING_FAILED')
  assert.equal(read.current.preview.attemptId, ATTEMPT_ID)
  assert.equal(read.current.preview.objectKey, OBJECT_KEY)
  assert.equal(read.current.preview.claimedSourceSha256, SHA256)
  assert.equal(read.current.history.attemptStatus, 'FAILED')
  assert.equal(read.current.history.putOutcome, 'UNKNOWN')
  assert.equal(read.current.history.claimedSourceSha256, SHA256)
})

test('real SQLite allows FAILED recording after Photo status changes', async (context) => {
  const value = await sqliteFixture(); context.after(() => value.database.close())
  value.database.prepare(`UPDATE gallery_photos SET status = 'approved', updated_at = ?
    WHERE id = ?`).run(FAILED_AT, PHOTO_ID)
  const result = await sqliteService(value).instance.failed(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ONE_ROW')
  assert.equal(result.reconciliation.decision, 'CONFIRMED_COMMITTED')
})

test('real SQLite stale command and History timestamp mismatch produce zero rows', async (context) => {
  for (const supplied of [
    command({ expectedCreatedAt: '2026-10-24T23:59:59.000Z' }),
    command({ attemptCreatedAt: '2026-10-25T00:01:01.000Z' }),
    command({ attemptId: OTHER_ATTEMPT_ID,
      exactObjectKey: `admin-preview/${PHOTO_ID}/v2/${OTHER_ATTEMPT_ID}/preview.webp` }),
  ]) {
    const value = await sqliteFixture(); context.after(() => value.database.close())
    const result = await sqliteService(value, 'NORMAL', supplied).instance.failed(PHOTO_ID)
    assert.equal(result.dispatchOutcome, 'RESOLVED_ZERO_ROWS')
    assert.equal(result.mayContinueProcessing, false)
    const read = await value.repository.getCurrentPreviewState(PHOTO_ID)
    assert.equal(read.current.preview.status, 'PROCESSING')
    assert.equal(read.current.revision, 1)
  }
})

test('real SQLite competing READY and RETIRED prevent FAILED completion', async (context) => {
  for (const competing of ['READY', 'RETIRED']) {
    const value = await sqliteFixture(); context.after(() => value.database.close())
    if (competing === 'READY') {
      value.database.prepare(`UPDATE gallery_admin_preview_derivatives
        SET status = 'READY', source_sha256 = ?, mime_type = 'image/webp',
            byte_length = 1024, width = 480, height = 320, completed_at = ?,
            updated_at = ?, revision = 2 WHERE photo_id = ?`).run(
        SHA256, FAILED_AT, FAILED_AT, PHOTO_ID,
      )
    } else {
      value.database.prepare(`UPDATE gallery_admin_preview_derivatives
        SET status = 'RETIRED', updated_at = ?, revision = 2 WHERE photo_id = ?`).run(
        FAILED_AT, PHOTO_ID,
      )
    }
    const result = await sqliteService(value).instance.failed(PHOTO_ID)
    assert.equal(result.dispatchOutcome, 'RESOLVED_ZERO_ROWS')
    assert.notEqual(result.reconciliation.decision, 'CONFIRMED_COMMITTED')
    assert.equal(result.mayContinueProcessing, false)
  }
})

test('real SQLite trigger abort rolls back Current and History', async (context) => {
  const value = await sqliteFixture(); context.after(() => value.database.close())
  value.database.exec(`CREATE TRIGGER test_abort_failed_history
    BEFORE UPDATE ON gallery_admin_preview_attempts
    WHEN NEW.attempt_status = 'FAILED'
    BEGIN SELECT RAISE(ABORT, 'test abort'); END`)
  const result = await sqliteService(value).instance.failed(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
  assert.equal(result.mayContinueProcessing, false)
  const read = await value.repository.getCurrentPreviewState(PHOTO_ID)
  assert.equal(read.current.preview.status, 'PROCESSING')
  assert.equal(read.current.revision, 1)
  assert.equal(read.current.history.attemptStatus, 'PROCESSING')
})

test('real SQLite commit then throw confirms exact FAILED read-back', async (context) => {
  const value = await sqliteFixture(); context.after(() => value.database.close())
  const result = await sqliteService(value, 'COMMIT_THEN_THROW').instance.failed(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
  assert.equal(result.reconciliation.decision, 'CONFIRMED_COMMITTED')
  assert.equal(result.mayContinueProcessing, true)
})

test('service exposes failed only and no retry, cleanup, R2, READY, or RETIRE mutation', () => {
  const value = service()
  assert.deepEqual(Object.getOwnPropertyNames(SealedGalleryAdminPreviewFailedService.prototype),
    ['constructor', 'failed'])
  for (const forbidden of ['retry', 'cleanup', 'put', 'delete', 'ready', 'retire', 'claim']) {
    assert.equal(forbidden in value.instance, false)
  }
})
