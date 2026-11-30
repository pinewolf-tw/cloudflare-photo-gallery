import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import {
  GALLERY_ADMIN_PREVIEW_CLAIM_SQL,
  SealedGalleryAdminPreviewClaimService,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewClaimService.ts'
import {
  GalleryAdminPreviewMutationCommandFactoryError,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewMutationCommandFactory.ts'
import {
  GalleryAdminPreviewRepository,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewRepository.ts'
import {
  TrustedGalleryAdminPreviewReconciliationOrchestrator,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewReconciliationOrchestrator.ts'

const SUBMISSION_ID = 'submission_123e4567-e89b-42d3-a456-426614174000'
const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174002'
const OTHER_ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174003'
const CREATED_AT = '2026-10-25T00:00:00.000Z'
const CLAIMED_AT = '2026-10-25T00:01:00.000Z'
const SHA256 = 'a'.repeat(64)
const OTHER_SHA256 = 'b'.repeat(64)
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
    attemptId: ATTEMPT_ID,
    exactObjectKey: OBJECT_KEY,
    claimedSourceSha256: SHA256,
    updatedAt: CLAIMED_AT,
    ...overrides,
  }
}

function pendingState() {
  return {
    revision: 0,
    preview: {
      photoId: PHOTO_ID, photoStatus: 'pending', status: 'PENDING', version: 1,
      attemptId: null, objectKey: null, mimeType: null, byteLength: null,
      width: null, height: null, sourceSha256: null, claimedSourceSha256: null,
      errorCode: null, createdAt: CREATED_AT, updatedAt: CREATED_AT, completedAt: null,
    },
    history: null,
  }
}

function processingState(value = command()) {
  return {
    revision: 1,
    preview: {
      ...pendingState().preview,
      status: 'PROCESSING', version: 2, attemptId: value.attemptId,
      objectKey: value.exactObjectKey, claimedSourceSha256: value.claimedSourceSha256,
      updatedAt: value.updatedAt,
    },
    history: {
      photoId: PHOTO_ID, version: 2, attemptId: value.attemptId,
      exactObjectKey: value.exactObjectKey, attemptStatus: 'PROCESSING',
      sourceSha256: null, claimedSourceSha256: value.claimedSourceSha256,
      putOutcome: 'UNKNOWN', createdAt: value.updatedAt, updatedAt: value.updatedAt,
      completedAt: null,
    },
  }
}

class StateReader {
  constructor() {
    this.current = pendingState()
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
    return {
      dispatch: async () => {
        this.dispatchCalls += 1
        if (this.behavior === 'THROW') throw new Error('write outcome unknown')
        if (this.behavior === 'COMMIT_THEN_THROW') {
          this.reader.current = processingState()
          throw new Error('response failed after commit')
        }
        if (this.behavior === 'ONE') {
          this.reader.current = processingState()
          return { changes: 1 }
        }
        if (this.behavior === 'ZERO') return { changes: 0 }
        if (this.behavior === 'MALFORMED') return { changes: '1' }
        return { changes: 2 }
      },
    }
  }
}

function service(options = {}) {
  const reader = options.reader ?? new StateReader()
  const statementRunner = options.statementRunner ?? new FakeRunner(reader)
  return {
    reader,
    statementRunner,
    instance: new SealedGalleryAdminPreviewClaimService({
      commandFactory: options.commandFactory ?? { createClaim: async () => command() },
      statementRunner,
      reconciliationOrchestrator: options.reconciliationOrchestrator
        ?? new TrustedGalleryAdminPreviewReconciliationOrchestrator(reader),
    }),
  }
}

test('valid claim uses fixed SQL, exact bound parameters, and one dispatch', async () => {
  const value = service()
  const result = await value.instance.claim(PHOTO_ID)
  assert.deepEqual(result, {
    dispatchOutcome: 'RESOLVED_ONE_ROW',
    reconciliation: { decision: 'CONFIRMED_COMMITTED', safeRetry: 'FORBIDDEN' },
    mayContinueProcessing: true, safeRetry: 'FORBIDDEN', cleanupAllowed: false,
  })
  assert.equal(value.statementRunner.dispatchCalls, 1)
  assert.equal(value.statementRunner.prepareCalls[0].sql, GALLERY_ADMIN_PREVIEW_CLAIM_SQL)
  assert.deepEqual(value.statementRunner.prepareCalls[0].parameters, [
    ATTEMPT_ID, OBJECT_KEY, SHA256, CLAIMED_AT,
    PHOTO_ID, CREATED_AT, CLAIMED_AT, SHA256,
  ])
  assert.equal(GALLERY_ADMIN_PREVIEW_CLAIM_SQL.includes(PHOTO_ID), false)
})

test('invalid photo ID and malformed command fail before dispatch', async () => {
  let factoryCalls = 0
  const first = service({ commandFactory: { createClaim: async () => { factoryCalls += 1 } } })
  assert.equal((await first.instance.claim('bad')).dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
  assert.equal(factoryCalls, 0)
  const second = service({ commandFactory: {
    createClaim: async () => ({ ...command(), claimedSourceSha256: OTHER_SHA256, extra: true }),
  } })
  assert.equal((await second.instance.claim(PHOTO_ID)).dispatchOutcome,
    'INPUT_INTEGRITY_FAILURE')
  assert.equal(second.statementRunner.dispatchCalls, 0)
})

for (const kind of ['NOT_ELIGIBLE', 'DATA_INTEGRITY_FAILURE', 'READ_UNAVAILABLE']) {
  test(`factory ${kind} fails before dispatch`, async () => {
    const value = service({ commandFactory: { createClaim: async () => {
      throw new GalleryAdminPreviewMutationCommandFactoryError(kind)
    } } })
    const result = await value.instance.claim(PHOTO_ID)
    assert.equal(result.dispatchOutcome,
      kind === 'DATA_INTEGRITY_FAILURE' ? 'INPUT_INTEGRITY_FAILURE' : 'NOT_DISPATCHED')
    assert.equal(result.reconciliation, null)
    assert.equal(value.statementRunner.dispatchCalls, 0)
  })
}

test('prepare failure is not dispatched or reconciled', async () => {
  let reconciliations = 0
  const reader = new StateReader()
  const statementRunner = new FakeRunner(reader, 'PREPARE_THROW')
  const value = service({ reader, statementRunner, reconciliationOrchestrator: {
    reconcileClaim: async () => { reconciliations += 1 },
  } })
  assert.equal((await value.instance.claim(PHOTO_ID)).dispatchOutcome, 'NOT_DISPATCHED')
  assert.equal(statementRunner.dispatchCalls, 0)
  assert.equal(reconciliations, 0)
})

for (const behavior of ['ZERO', 'THROW', 'MALFORMED', 'TWO']) {
  test(`${behavior} dispatch outcome reconciles fail closed without retry`, async () => {
    const reader = new StateReader()
    const statementRunner = new FakeRunner(reader, behavior)
    const value = service({ reader, statementRunner })
    const result = await value.instance.claim(PHOTO_ID)
    assert.equal(result.dispatchOutcome, behavior === 'ZERO'
      ? 'RESOLVED_ZERO_ROWS' : 'OUTCOME_UNKNOWN')
    assert.equal(result.reconciliation.decision, 'STILL_AMBIGUOUS')
    assert.equal(result.mayContinueProcessing, false)
    assert.equal(result.safeRetry, 'FORBIDDEN')
    assert.equal(result.cleanupAllowed, false)
    assert.equal(statementRunner.dispatchCalls, 1)
  })
}

test('commit then throw continues only after authoritative reconciliation', async () => {
  const reader = new StateReader()
  const value = service({ reader, statementRunner: new FakeRunner(reader, 'COMMIT_THEN_THROW') })
  const result = await value.instance.claim(PHOTO_ID)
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
    source.exactObjectKey = `admin-preview/${PHOTO_ID}/v2/${OTHER_ATTEMPT_ID}/preview.webp`
    return originalPrepare(sql, parameters)
  }
  const value = service({
    reader, statementRunner: runner,
    commandFactory: { createClaim: async () => source },
    reconciliationOrchestrator: { reconcileClaim: async (snapshot) => {
      reconciled = snapshot
      return { decision: 'CONFIRMED_COMMITTED', safeRetry: 'FORBIDDEN' }
    } },
  })
  await value.instance.claim(PHOTO_ID)
  assert.equal(runner.prepareCalls[0].parameters[0], ATTEMPT_ID)
  assert.equal(reconciled.attemptId, ATTEMPT_ID)
  assert.equal(Object.isFrozen(reconciled), true)
})

test('malformed reconciliation and read failure cannot authorize processing', async () => {
  const first = service({ reconciliationOrchestrator: {
    reconcileClaim: async () => ({ decision: 'CONFIRMED_COMMITTED', safeRetry: 'ALLOWED' }),
  } })
  const malformed = await first.instance.claim(PHOTO_ID)
  assert.equal(malformed.reconciliation.decision, 'DATA_INTEGRITY_FAILURE')
  assert.equal(malformed.mayContinueProcessing, false)
  const reader = new StateReader()
  reader.getCurrentPreviewState = async () => { throw new Error('read unavailable') }
  const unavailable = await service({ reader }).instance.claim(PHOTO_ID)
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
  const repository = new GalleryAdminPreviewRepository(new SQLiteD1(database))
  return { database, repository }
}

function sqliteService(value, mode = 'NORMAL', supplied = command()) {
  const runner = new SQLiteRunner(value.database, mode)
  return { runner, instance: new SealedGalleryAdminPreviewClaimService({
    commandFactory: { createClaim: async () => supplied },
    statementRunner: runner,
    reconciliationOrchestrator:
      new TrustedGalleryAdminPreviewReconciliationOrchestrator(value.repository),
  }) }
}

test('real SQLite winner creates one matching PROCESSING History atomically', async (context) => {
  const value = await sqliteFixture(); context.after(() => value.database.close())
  const serviceValue = sqliteService(value)
  const result = await serviceValue.instance.claim(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ONE_ROW')
  assert.equal(result.reconciliation.decision, 'CONFIRMED_COMMITTED')
  const current = await value.repository.getCurrentPreviewState(PHOTO_ID)
  assert.equal(current.current.preview.status, 'PROCESSING')
  assert.equal(current.current.preview.version, 2)
  assert.equal(current.current.revision, 1)
  assert.equal(current.current.preview.attemptId, ATTEMPT_ID)
  assert.equal(current.current.preview.objectKey, OBJECT_KEY)
  assert.equal(current.current.preview.claimedSourceSha256, SHA256)
  assert.equal(current.current.history.createdAt, CLAIMED_AT)
  assert.equal(current.current.history.attemptId, ATTEMPT_ID)
  assert.equal(current.current.history.exactObjectKey, OBJECT_KEY)
  assert.equal(current.current.history.claimedSourceSha256, SHA256)
  assert.equal(value.database.prepare(
    'SELECT count(*) AS count FROM gallery_admin_preview_attempts WHERE photo_id = ?',
  ).get(PHOTO_ID).count, 1)
})

test('real SQLite loser and competing claim do not create another attempt', async (context) => {
  const value = await sqliteFixture(); context.after(() => value.database.close())
  await sqliteService(value).instance.claim(PHOTO_ID)
  const competing = command({
    attemptId: OTHER_ATTEMPT_ID,
    exactObjectKey: `admin-preview/${PHOTO_ID}/v2/${OTHER_ATTEMPT_ID}/preview.webp`,
  })
  const result = await sqliteService(value, 'NORMAL', competing).instance.claim(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ZERO_ROWS')
  assert.equal(result.reconciliation.decision, 'CONFIRMED_NOT_COMMITTED')
  assert.equal(result.mayContinueProcessing, false)
  assert.equal(value.database.prepare(
    'SELECT count(*) AS count FROM gallery_admin_preview_attempts WHERE photo_id = ?',
  ).get(PHOTO_ID).count, 1)
})

test('real SQLite commit then throw is recovered from exact Repository evidence', async (context) => {
  const value = await sqliteFixture(); context.after(() => value.database.close())
  const result = await sqliteService(value, 'COMMIT_THEN_THROW').instance.claim(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
  assert.equal(result.reconciliation.decision, 'CONFIRMED_COMMITTED')
  assert.equal(result.mayContinueProcessing, true)
})

for (const race of ['STATUS', 'SHA']) {
  test(`real SQLite Photo ${race} race yields zero rows and no History`, async (context) => {
    const value = await sqliteFixture(); context.after(() => value.database.close())
    if (race === 'STATUS') {
      value.database.prepare(`UPDATE gallery_photos
        SET status = 'approved', updated_at = ? WHERE id = ?`).run(CLAIMED_AT, PHOTO_ID)
    } else {
      value.database.prepare(`UPDATE gallery_photos
        SET original_sha256 = ?, updated_at = ? WHERE id = ?`).run(
        OTHER_SHA256, CLAIMED_AT, PHOTO_ID,
      )
    }
    const result = await sqliteService(value).instance.claim(PHOTO_ID)
    assert.equal(result.dispatchOutcome, 'RESOLVED_ZERO_ROWS')
    assert.equal(result.mayContinueProcessing, false)
    assert.equal(value.database.prepare(
      'SELECT count(*) AS count FROM gallery_admin_preview_attempts',
    ).get().count, 0)
  })
}

test('real SQLite unique collision aborts the statement and preserves PENDING', async (context) => {
  const value = await sqliteFixture(); context.after(() => value.database.close())
  const otherPhoto = 'photo_123e4567-e89b-42d3-a456-426614174004'
  value.database.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, original_object_key, original_sha256, original_mime_type,
    original_bytes, rejected_at, purge_after, created_at, updated_at
  ) VALUES (?, ?, 'pending', 1, 'upload-2', '2026-10-25', 'Photographer',
    ?, ?, 'image/jpeg', 1024, NULL, NULL, ?, ?)`).run(
    otherPhoto, SUBMISSION_ID, `originals/${otherPhoto}.jpg`, SHA256, CREATED_AT, CREATED_AT,
  )
  value.database.prepare(`INSERT INTO gallery_admin_preview_derivatives
    (photo_id, version, status, revision, created_at, updated_at)
    VALUES (?, 1, 'PENDING', 0, ?, ?)`).run(otherPhoto, CREATED_AT, CREATED_AT)
  value.database.prepare(GALLERY_ADMIN_PREVIEW_CLAIM_SQL).run(
    ATTEMPT_ID, `admin-preview/${otherPhoto}/v2/${ATTEMPT_ID}/preview.webp`, SHA256,
    CLAIMED_AT, otherPhoto, CREATED_AT, CLAIMED_AT, SHA256,
  )
  const result = await sqliteService(value).instance.claim(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
  assert.equal(result.mayContinueProcessing, false)
  const current = await value.repository.getCurrentPreviewState(PHOTO_ID)
  assert.equal(current.current.preview.status, 'PENDING')
  assert.equal(current.current.revision, 0)
})

test('service exposes claim only and no retry, cleanup, R2, or other mutation', () => {
  const value = service()
  assert.deepEqual(Object.getOwnPropertyNames(SealedGalleryAdminPreviewClaimService.prototype),
    ['constructor', 'claim'])
  for (const forbidden of ['retry', 'cleanup', 'put', 'delete', 'ready', 'failed', 'retire']) {
    assert.equal(forbidden in value.instance, false)
  }
})
