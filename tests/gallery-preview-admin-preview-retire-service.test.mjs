import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import {
  GALLERY_ADMIN_PREVIEW_RETIRE_SQL,
  SealedGalleryAdminPreviewRetireService,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewRetireService.ts'
import { GalleryAdminPreviewRepository } from '../gallery-preview/functions/_lib/galleryAdminPreviewRepository.ts'
import { TrustedGalleryAdminPreviewReconciliationOrchestrator } from '../gallery-preview/functions/_lib/galleryAdminPreviewReconciliationOrchestrator.ts'
import { GalleryAdminPreviewMutationCommandFactoryError } from '../gallery-preview/functions/_lib/galleryAdminPreviewMutationCommandFactory.ts'

const SUBMISSION_ID = 'submission_123e4567-e89b-42d3-a456-426614174000'
const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174002'
const CREATED_AT = '2026-10-25T00:00:00.000Z'
const CLAIMED_AT = '2026-10-25T00:01:00.000Z'
const COMPLETED_AT = '2026-10-25T00:02:00.000Z'
const RETIRED_AT = '2026-10-25T00:03:00.000Z'
const SHA256 = 'a'.repeat(64)
const OBJECT_KEY = `admin-preview/${PHOTO_ID}/v2/${ATTEMPT_ID}/preview.webp`

const migrations = await Promise.all(['0001_gallery.sql', '0003_gallery_admin_preview_derivatives.sql',
  '0004_gallery_admin_preview_claimed_source.sql'].map((name) =>
  readFile(new URL(`../migrations/gallery/${name}`, import.meta.url), 'utf8')))

function state(origin = 'PENDING') {
  const attempt = origin !== 'PENDING'
  const ready = origin === 'READY'
  const failed = origin === 'FAILED'
  const revision = origin === 'PENDING' ? 0 : origin === 'PROCESSING' ? 1 : 2
  const updatedAt = origin === 'PENDING' ? CREATED_AT : origin === 'PROCESSING' ? CLAIMED_AT : COMPLETED_AT
  const preview = {
    photoId: PHOTO_ID, photoStatus: 'pending', status: origin,
    version: attempt ? 2 : 1, attemptId: attempt ? ATTEMPT_ID : null,
    objectKey: attempt ? OBJECT_KEY : null, mimeType: ready ? 'image/webp' : null,
    byteLength: ready ? 1024 : null, width: ready ? 480 : null, height: ready ? 320 : null,
    sourceSha256: ready ? SHA256 : null, claimedSourceSha256: attempt ? SHA256 : null,
    errorCode: failed ? 'PROCESSING_FAILED' : null, createdAt: CREATED_AT, updatedAt,
    completedAt: ready ? COMPLETED_AT : null,
  }
  const history = attempt ? {
    photoId: PHOTO_ID, version: 2, attemptId: ATTEMPT_ID, exactObjectKey: OBJECT_KEY,
    attemptStatus: origin, sourceSha256: ready ? SHA256 : null,
    claimedSourceSha256: SHA256, putOutcome: ready ? 'STORED' : 'UNKNOWN',
    createdAt: CLAIMED_AT, updatedAt, completedAt: ready ? COMPLETED_AT : null,
  } : null
  return { revision, preview, history }
}

function command(origin = 'PENDING') {
  return { photoId: PHOTO_ID, expected: state(origin), updatedAt: RETIRED_AT }
}

class StateReader {
  constructor(origin = 'PENDING') { this.current = state(origin) }
  async getCurrentPreviewState() {
    return { kind: 'FOUND', photoStatus: 'pending', current: this.current }
  }
}

class FakeRunner {
  constructor(reader, behavior = 'ONE') {
    this.reader = reader; this.behavior = behavior; this.prepareCalls = []; this.dispatchCalls = 0
  }
  prepare(sql, parameters) {
    this.prepareCalls.push({ sql, parameters })
    if (this.behavior === 'PREPARE_THROW') throw new Error('prepare')
    return { dispatch: async () => {
      this.dispatchCalls += 1
      if (this.behavior === 'THROW') throw new Error('unknown')
      if (this.behavior === 'ONE' || this.behavior === 'COMMIT_THEN_THROW') {
        this.reader.current = retired(this.reader.current)
      }
      if (this.behavior === 'COMMIT_THEN_THROW') throw new Error('commit then throw')
      if (this.behavior === 'ZERO') return { changes: 0 }
      if (this.behavior === 'MALFORMED') return { changes: '1' }
      return { changes: 1 }
    } }
  }
}

function retired(current) {
  return {
    revision: current.revision + 1,
    preview: { ...current.preview, status: 'RETIRED', updatedAt: RETIRED_AT },
    history: current.history === null ? null
      : { ...current.history, attemptStatus: 'RETIRED', updatedAt: RETIRED_AT },
  }
}

function service(origin = 'PENDING', options = {}) {
  const reader = options.reader ?? new StateReader(origin)
  const runner = options.runner ?? new FakeRunner(reader, options.behavior)
  return { reader, runner, instance: new SealedGalleryAdminPreviewRetireService({
    commandFactory: options.factory ?? { createRetire: async () => command(origin) },
    statementRunner: runner,
    reconciliationOrchestrator: options.orchestrator
      ?? new TrustedGalleryAdminPreviewReconciliationOrchestrator(reader),
  }) }
}

for (const origin of ['PENDING', 'PROCESSING', 'READY', 'FAILED']) {
  test(`${origin} retires with one dispatch and exact reconciliation`, async () => {
    const value = service(origin)
    const result = await value.instance.retire(PHOTO_ID)
    assert.equal(result.dispatchOutcome, 'RESOLVED_ONE_ROW')
    assert.equal(result.reconciliation.decision, 'CONFIRMED_COMMITTED')
    assert.equal(result.mayContinueProcessing, true)
    assert.equal(result.safeRetry, 'FORBIDDEN')
    assert.equal(result.cleanupAllowed, false)
    assert.equal(value.runner.dispatchCalls, 1)
    assert.equal(value.runner.prepareCalls[0].sql, GALLERY_ADMIN_PREVIEW_RETIRE_SQL)
  })
}

test('fixed SQL uses NULL-safe identity comparisons and complete History fencing', () => {
  for (const fragment of ['attempt_id IS ?', 'object_key IS ?', 'source_sha256 IS ?',
    'completed_at IS ?', "attempt_status = ?", 'put_outcome = ?', 'NOT EXISTS']) {
    assert.equal(GALLERY_ADMIN_PREVIEW_RETIRE_SQL.includes(fragment), true)
  }
  assert.equal(GALLERY_ADMIN_PREVIEW_RETIRE_SQL.includes(PHOTO_ID), false)
})

test('invalid photo and malformed hostile commands fail before dispatch', async () => {
  const first = service()
  assert.equal((await first.instance.retire('bad')).dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
  assert.equal(first.runner.dispatchCalls, 0)
  const accessor = command()
  Object.defineProperty(accessor, 'photoId', { enumerable: true, get: () => PHOTO_ID })
  const second = service('PENDING', { factory: { createRetire: async () => accessor } })
  assert.equal((await second.instance.retire(PHOTO_ID)).dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
  const proxy = new Proxy(command(), { ownKeys() { throw new Error('trap') } })
  const third = service('PENDING', { factory: { createRetire: async () => proxy } })
  assert.equal((await third.instance.retire(PHOTO_ID)).dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
})

test('already RETIRED is rejected by the Factory contract before dispatch', async () => {
  const value = service('PENDING', { factory: { createRetire: async () => {
    throw new GalleryAdminPreviewMutationCommandFactoryError('NOT_ELIGIBLE')
  } } })
  value.reader.current = retired(value.reader.current)
  const result = await value.instance.retire(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'NOT_DISPATCHED')
  assert.equal(result.reconciliation, null)
  assert.equal(result.mayContinueProcessing, false)
  assert.equal(result.safeRetry, 'FORBIDDEN')
  assert.equal(result.cleanupAllowed, false)
  assert.equal(value.runner.dispatchCalls, 0)
})

test('prepare failure performs no dispatch or reconciliation', async () => {
  let reconciliations = 0
  const reader = new StateReader('PROCESSING')
  const runner = new FakeRunner(reader, 'PREPARE_THROW')
  const value = service('PROCESSING', { reader, runner, orchestrator: {
    reconcileRetire: async () => { reconciliations += 1 },
  } })
  const result = await value.instance.retire(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'NOT_DISPATCHED')
  assert.equal(result.reconciliation, null)
  assert.equal(runner.dispatchCalls, 0)
  assert.equal(reconciliations, 0)
})

for (const kind of ['NOT_ELIGIBLE', 'READ_UNAVAILABLE', 'DATA_INTEGRITY_FAILURE']) {
  test(`factory ${kind} fails closed before dispatch`, async () => {
    const value = service('PENDING', { factory: { createRetire: async () => {
      throw new GalleryAdminPreviewMutationCommandFactoryError(kind)
    } } })
    const result = await value.instance.retire(PHOTO_ID)
    assert.equal(result.dispatchOutcome,
      kind === 'DATA_INTEGRITY_FAILURE' ? 'INPUT_INTEGRITY_FAILURE' : 'NOT_DISPATCHED')
    assert.equal(value.runner.dispatchCalls, 0)
  })
}

for (const behavior of ['ZERO', 'THROW', 'MALFORMED']) {
  test(`${behavior} outcome reconciles without retry or cleanup`, async () => {
    const value = service('PROCESSING', { behavior })
    const result = await value.instance.retire(PHOTO_ID)
    assert.equal(result.mayContinueProcessing, false)
    assert.equal(result.safeRetry, 'FORBIDDEN')
    assert.equal(result.cleanupAllowed, false)
    assert.equal(value.runner.dispatchCalls, 1)
  })
}

for (const [name, response] of [
  ['NaN', { changes: Number.NaN }],
  ['Infinity', { changes: Number.POSITIVE_INFINITY }],
  ['negative Infinity', { changes: Number.NEGATIVE_INFINITY }],
  ['negative', { changes: -1 }],
  ['fractional', { changes: 0.5 }],
  ['unsafe integer', { changes: Number.MAX_SAFE_INTEGER + 1 }],
  ['non-number', { changes: '1' }],
  ['missing changes', {}],
  ['more than one row', { changes: 2 }],
]) {
  test(`hostile affected-row metadata ${name} cannot directly authorize continuation`, async () => {
    const reader = new StateReader('PROCESSING')
    let dispatchCalls = 0
    const runner = { prepare: () => ({ dispatch: async () => {
      dispatchCalls += 1
      return response
    } }) }
    const result = await service('PROCESSING', { reader, runner }).instance.retire(PHOTO_ID)
    assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
    assert.notEqual(result.reconciliation.decision, 'CONFIRMED_COMMITTED')
    assert.equal(result.mayContinueProcessing, false)
    assert.equal(result.safeRetry, 'FORBIDDEN')
    assert.equal(result.cleanupAllowed, false)
    assert.equal(dispatchCalls, 1)
  })
}

test('malformed affected-row metadata cannot override exact committed read-back', async () => {
  const reader = new StateReader('PROCESSING')
  const runner = { prepare: () => ({ dispatch: async () => {
    reader.current = retired(reader.current)
    return { changes: Number.NaN }
  } }) }
  const result = await service('PROCESSING', { reader, runner }).instance.retire(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
  assert.equal(result.reconciliation.decision, 'CONFIRMED_COMMITTED')
  assert.equal(result.mayContinueProcessing, true)
  assert.equal(result.safeRetry, 'FORBIDDEN')
  assert.equal(result.cleanupAllowed, false)
})

test('read-back unavailable after dispatch remains ambiguous without a second dispatch', async () => {
  const reader = new StateReader('PROCESSING')
  reader.getCurrentPreviewState = async () => { throw new Error('read unavailable') }
  const runner = new FakeRunner(reader, 'ONE')
  const result = await service('PROCESSING', { reader, runner }).instance.retire(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ONE_ROW')
  assert.equal(result.reconciliation.decision, 'STILL_AMBIGUOUS')
  assert.equal(result.mayContinueProcessing, false)
  assert.equal(result.safeRetry, 'FORBIDDEN')
  assert.equal(result.cleanupAllowed, false)
  assert.equal(runner.dispatchCalls, 1)
})

test('nested command mutation during dispatch cannot alter SQL or reconciliation snapshot', async () => {
  const source = command('PROCESSING')
  const reader = new StateReader('PROCESSING')
  let releaseDispatch
  let dispatchStarted
  const started = new Promise((resolve) => { dispatchStarted = resolve })
  const blocked = new Promise((resolve) => { releaseDispatch = resolve })
  let parameters
  let reconciled
  const runner = { prepare: (_sql, supplied) => {
    parameters = supplied
    return { dispatch: async () => {
      dispatchStarted()
      await blocked
      reader.current = retired(reader.current)
      return { changes: 1 }
    } }
  } }
  const instance = service('PROCESSING', {
    reader, runner, factory: { createRetire: async () => source },
    orchestrator: { reconcileRetire: async (snapshot) => {
      reconciled = snapshot
      return new TrustedGalleryAdminPreviewReconciliationOrchestrator(reader)
        .reconcileRetire(snapshot)
    } },
  }).instance
  const pending = instance.retire(PHOTO_ID)
  await started
  source.expected.preview.status = 'FAILED'
  source.expected.preview.attemptId = 'attempt_123e4567-e89b-42d3-a456-426614174099'
  source.expected.history.attemptStatus = 'FAILED'
  source.expected.history.updatedAt = COMPLETED_AT
  releaseDispatch()
  const result = await pending
  assert.equal(parameters[2], 'PROCESSING')
  assert.equal(parameters[7], ATTEMPT_ID)
  assert.equal(parameters[22], 'PROCESSING')
  assert.equal(parameters[27], CLAIMED_AT)
  assert.equal(reconciled.expected.preview.status, 'PROCESSING')
  assert.equal(reconciled.expected.preview.attemptId, ATTEMPT_ID)
  assert.equal(reconciled.expected.history.attemptStatus, 'PROCESSING')
  assert.equal(reconciled.expected.history.updatedAt, CLAIMED_AT)
  assert.equal(result.reconciliation.decision, 'CONFIRMED_COMMITTED')
  assert.equal(result.safeRetry, 'FORBIDDEN')
  assert.equal(result.cleanupAllowed, false)
})

for (const [name, mutate] of [
  ['Preview accessor', (value) => Object.defineProperty(value.expected.preview, 'status', {
    enumerable: true, get: () => 'PROCESSING',
  })],
  ['Preview symbol', (value) => { value.expected.preview[Symbol('hostile')] = true }],
  ['Preview extra key', (value) => { value.expected.preview.extra = true }],
  ['Preview abnormal prototype', (value) => Object.setPrototypeOf(value.expected.preview, {})],
  ['Preview throwing Proxy', (value) => { value.expected.preview = new Proxy(
    value.expected.preview, { ownKeys() { throw new Error('trap') } },
  ) }],
  ['malformed Current', (value) => { value.expected.revision = '1' }],
  ['malformed History', (value) => { value.expected.history.putOutcome = 'STORED' }],
]) {
  test(`hostile nested input ${name} fails closed before dispatch`, async () => {
    const supplied = command('PROCESSING')
    mutate(supplied)
    const value = service('PROCESSING', { factory: { createRetire: async () => supplied } })
    const result = await value.instance.retire(PHOTO_ID)
    assert.equal(result.dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
    assert.equal(result.reconciliation, null)
    assert.equal(value.runner.dispatchCalls, 0)
  })
}

test('commit then throw confirms retirement using the same immutable snapshot', async () => {
  const source = command('READY')
  let reconciled
  const reader = new StateReader('READY')
  const runner = new FakeRunner(reader, 'COMMIT_THEN_THROW')
  const value = service('READY', {
    reader, runner, factory: { createRetire: async () => source },
    orchestrator: { reconcileRetire: async (snapshot) => {
      reconciled = snapshot
      return new TrustedGalleryAdminPreviewReconciliationOrchestrator(reader)
        .reconcileRetire(snapshot)
    } },
  })
  const result = await value.instance.retire(PHOTO_ID)
  source.expected.preview.status = 'FAILED'
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
  assert.equal(result.reconciliation.decision, 'CONFIRMED_COMMITTED')
  assert.equal(reconciled.expected.preview.status, 'READY')
  assert.equal(Object.isFrozen(reconciled.expected.preview), true)
})

test('malformed reconciliation cannot authorize continuation', async () => {
  const value = service('PENDING', { orchestrator: {
    reconcileRetire: async () => ({ decision: 'CONFIRMED_COMMITTED', safeRetry: 'ALLOWED' }),
  } })
  const result = await value.instance.retire(PHOTO_ID)
  assert.equal(result.reconciliation.decision, 'DATA_INTEGRITY_FAILURE')
  assert.equal(result.mayContinueProcessing, false)
})

class SQLiteStatement {
  constructor(database, sql, values = []) { this.database = database; this.sql = sql; this.values = values }
  bind(...values) { return new SQLiteStatement(this.database, this.sql, values) }
  async first() { return this.database.prepare(this.sql).get(...this.values) ?? null }
}
class SQLiteD1 { constructor(database) { this.database = database } prepare(sql) { return new SQLiteStatement(this.database, sql) } }
class SQLiteRunner {
  constructor(database, mode = 'NORMAL') { this.database = database; this.mode = mode }
  prepare(sql, parameters) { return { dispatch: async () => {
    const result = this.database.prepare(sql).run(...parameters)
    if (this.mode === 'COMMIT_THEN_THROW') throw new Error('after commit')
    return { changes: Number(result.changes) }
  } } }
}

async function sqliteFixture(origin) {
  const database = new DatabaseSync(':memory:'); database.exec('PRAGMA foreign_keys = ON')
  for (const migration of migrations) database.exec(migration)
  database.prepare(`INSERT INTO gallery_submissions
    (id, source, status, draft_expires_at, expected_photo_count, created_at)
    VALUES (?, 'admin', 'pending', ?, 1, ?)`).run(SUBMISSION_ID, '2026-10-26T00:00:00.000Z', CREATED_AT)
  database.prepare(`INSERT INTO gallery_photos (id, submission_id, status, sort_order,
    upload_idempotency_key, taken_date, photographer_name, original_object_key,
    original_sha256, original_mime_type, original_bytes, rejected_at, purge_after,
    created_at, updated_at) VALUES (?, ?, 'pending', 0, 'upload-1', '2026-10-25',
    'Photographer', ?, ?, 'image/jpeg', 1024, NULL, NULL, ?, ?)`).run(
    PHOTO_ID, SUBMISSION_ID, `originals/${PHOTO_ID}.jpg`, SHA256, CREATED_AT, CREATED_AT)
  database.prepare(`INSERT INTO gallery_admin_preview_derivatives
    (photo_id, version, status, revision, created_at, updated_at)
    VALUES (?, 1, 'PENDING', 0, ?, ?)`).run(PHOTO_ID, CREATED_AT, CREATED_AT)
  if (origin !== 'PENDING') {
    const claimSql = (await import('../gallery-preview/functions/_lib/galleryAdminPreviewClaimService.ts')).GALLERY_ADMIN_PREVIEW_CLAIM_SQL
    database.prepare(claimSql).run(ATTEMPT_ID, OBJECT_KEY, SHA256, CLAIMED_AT,
      PHOTO_ID, CREATED_AT, CLAIMED_AT, SHA256)
  }
  if (origin === 'FAILED') {
    const failedSql = (await import('../gallery-preview/functions/_lib/galleryAdminPreviewFailedService.ts')).GALLERY_ADMIN_PREVIEW_FAILED_SQL
    database.prepare(failedSql).run('PROCESSING_FAILED', COMPLETED_AT, PHOTO_ID,
      CREATED_AT, COMPLETED_AT, ATTEMPT_ID, OBJECT_KEY, CLAIMED_AT)
  }
  if (origin === 'READY') {
    database.prepare(`UPDATE gallery_admin_preview_derivatives SET status='READY',
      source_sha256=?, mime_type='image/webp', byte_length=1024, width=480, height=320,
      revision=revision+1, updated_at=?, completed_at=? WHERE photo_id=?`).run(
      SHA256, COMPLETED_AT, COMPLETED_AT, PHOTO_ID)
  }
  const repository = new GalleryAdminPreviewRepository(new SQLiteD1(database))
  const factory = { createRetire: async () => ({
    photoId: PHOTO_ID, expected: (await repository.getCurrentPreviewState(PHOTO_ID)).current,
    updatedAt: RETIRED_AT,
  }) }
  return { database, repository, factory }
}

for (const origin of ['PENDING', 'PROCESSING', 'READY', 'FAILED']) {
  test(`real SQLite retires ${origin} and preserves exact metadata`, async (context) => {
    const value = await sqliteFixture(origin); context.after(() => value.database.close())
    const instance = new SealedGalleryAdminPreviewRetireService({
      commandFactory: value.factory,
      statementRunner: new SQLiteRunner(value.database),
      reconciliationOrchestrator: new TrustedGalleryAdminPreviewReconciliationOrchestrator(value.repository),
    })
    const result = await instance.retire(PHOTO_ID)
    assert.equal(result.reconciliation.decision, 'CONFIRMED_COMMITTED')
    const after = await value.repository.getCurrentPreviewState(PHOTO_ID)
    assert.equal(after.current.preview.status, 'RETIRED')
    assert.equal(after.current.revision, state(origin).revision + 1)
    if (origin === 'PENDING') assert.equal(after.current.history, null)
    else assert.equal(after.current.history.attemptStatus, 'RETIRED')
    if (origin === 'READY') assert.equal(after.current.preview.sourceSha256, SHA256)
    if (origin === 'FAILED') assert.equal(after.current.preview.errorCode, 'PROCESSING_FAILED')
  })
}

test('real SQLite trigger abort rolls back Current and History', async (context) => {
  const value = await sqliteFixture('PROCESSING'); context.after(() => value.database.close())
  value.database.exec(`CREATE TRIGGER test_abort_retire_history BEFORE UPDATE ON
    gallery_admin_preview_attempts WHEN NEW.attempt_status='RETIRED'
    BEGIN SELECT RAISE(ABORT, 'test abort'); END`)
  const instance = new SealedGalleryAdminPreviewRetireService({
    commandFactory: value.factory, statementRunner: new SQLiteRunner(value.database),
    reconciliationOrchestrator: new TrustedGalleryAdminPreviewReconciliationOrchestrator(value.repository),
  })
  const result = await instance.retire(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
  const after = await value.repository.getCurrentPreviewState(PHOTO_ID)
  assert.equal(after.current.preview.status, 'PROCESSING')
  assert.equal(after.current.history.attemptStatus, 'PROCESSING')
})

test('real SQLite commit then throw reconciles exact RETIRED state', async (context) => {
  const value = await sqliteFixture('FAILED'); context.after(() => value.database.close())
  const instance = new SealedGalleryAdminPreviewRetireService({
    commandFactory: value.factory, statementRunner: new SQLiteRunner(value.database, 'COMMIT_THEN_THROW'),
    reconciliationOrchestrator: new TrustedGalleryAdminPreviewReconciliationOrchestrator(value.repository),
  })
  const result = await instance.retire(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
  assert.equal(result.reconciliation.decision, 'CONFIRMED_COMMITTED')
})

for (const competing of ['READY', 'FAILED']) {
  test(`real SQLite competing ${competing} wins and stale RETIRE CAS changes zero rows`, async (context) => {
    const value = await sqliteFixture('PROCESSING'); context.after(() => value.database.close())
    const staleCommand = await value.factory.createRetire()
    if (competing === 'READY') {
      value.database.prepare(`UPDATE gallery_admin_preview_derivatives SET status='READY',
        source_sha256=?, mime_type='image/webp', byte_length=1024, width=480, height=320,
        revision=revision+1, updated_at=?, completed_at=? WHERE photo_id=?`).run(
        SHA256, COMPLETED_AT, COMPLETED_AT, PHOTO_ID)
    } else {
      const failedSql = (await import('../gallery-preview/functions/_lib/galleryAdminPreviewFailedService.ts')).GALLERY_ADMIN_PREVIEW_FAILED_SQL
      value.database.prepare(failedSql).run('PROCESSING_FAILED', COMPLETED_AT, PHOTO_ID,
        CREATED_AT, COMPLETED_AT, ATTEMPT_ID, OBJECT_KEY, CLAIMED_AT)
    }
    const instance = new SealedGalleryAdminPreviewRetireService({
      commandFactory: { createRetire: async () => staleCommand },
      statementRunner: new SQLiteRunner(value.database),
      reconciliationOrchestrator: new TrustedGalleryAdminPreviewReconciliationOrchestrator(value.repository),
    })
    const result = await instance.retire(PHOTO_ID)
    assert.equal(result.dispatchOutcome, 'RESOLVED_ZERO_ROWS')
    assert.equal(result.reconciliation.decision, 'CONFIRMED_NOT_COMMITTED')
    assert.equal(result.mayContinueProcessing, false)
    assert.equal(result.safeRetry, 'FORBIDDEN')
    assert.equal(result.cleanupAllowed, false)
    const after = await value.repository.getCurrentPreviewState(PHOTO_ID)
    assert.equal(after.current.preview.status, competing)
  })
}

test('real SQLite competing RETIRE with different timestamp is not attributed to stale command', async (context) => {
  const value = await sqliteFixture('PROCESSING'); context.after(() => value.database.close())
  const staleCommand = await value.factory.createRetire()
  const winningCommand = { ...staleCommand, updatedAt: '2026-10-25T00:04:00.000Z' }
  const winner = new SealedGalleryAdminPreviewRetireService({
    commandFactory: { createRetire: async () => winningCommand },
    statementRunner: new SQLiteRunner(value.database),
    reconciliationOrchestrator: new TrustedGalleryAdminPreviewReconciliationOrchestrator(value.repository),
  })
  assert.equal((await winner.retire(PHOTO_ID)).reconciliation.decision, 'CONFIRMED_COMMITTED')
  const loser = new SealedGalleryAdminPreviewRetireService({
    commandFactory: { createRetire: async () => staleCommand },
    statementRunner: new SQLiteRunner(value.database),
    reconciliationOrchestrator: new TrustedGalleryAdminPreviewReconciliationOrchestrator(value.repository),
  })
  const result = await loser.retire(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ZERO_ROWS')
  assert.equal(result.reconciliation.decision, 'CONFIRMED_NOT_COMMITTED')
  assert.equal(result.mayContinueProcessing, false)
  assert.equal(result.safeRetry, 'FORBIDDEN')
  assert.equal(result.cleanupAllowed, false)
})

test('real SQLite rejects stale History mutation before RETIRE and preserves exact identity', async (context) => {
  const value = await sqliteFixture('PROCESSING'); context.after(() => value.database.close())
  assert.throws(() => value.database.prepare(`UPDATE gallery_admin_preview_attempts
    SET updated_at=? WHERE photo_id=? AND version=2`).run(COMPLETED_AT, PHOTO_ID))
  const before = await value.repository.getCurrentPreviewState(PHOTO_ID)
  assert.equal(before.current.history.updatedAt, CLAIMED_AT)
  assert.equal(before.current.history.attemptStatus, 'PROCESSING')
  const instance = new SealedGalleryAdminPreviewRetireService({
    commandFactory: value.factory,
    statementRunner: new SQLiteRunner(value.database),
    reconciliationOrchestrator: new TrustedGalleryAdminPreviewReconciliationOrchestrator(value.repository),
  })
  const result = await instance.retire(PHOTO_ID)
  assert.equal(result.reconciliation.decision, 'CONFIRMED_COMMITTED')
})

test('service exposes retire only and no retry, cleanup, R2, or other mutation', () => {
  const value = service()
  assert.deepEqual(Object.getOwnPropertyNames(SealedGalleryAdminPreviewRetireService.prototype),
    ['constructor', 'retire'])
  for (const forbidden of ['retry', 'cleanup', 'put', 'delete', 'ready', 'failed', 'claim']) {
    assert.equal(forbidden in value.instance, false)
  }
})
