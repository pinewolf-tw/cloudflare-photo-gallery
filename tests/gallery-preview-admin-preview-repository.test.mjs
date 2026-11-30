import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import {
  GalleryAdminPreviewRepository,
  GalleryAdminPreviewRepositoryError,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewRepository.ts'
import { createGalleryAdminPreviewProcessingSession } from '../gallery-preview/functions/_lib/galleryAdminPreviewProcessingSession.ts'

const SUBMISSION_ID = 'submission_123e4567-e89b-42d3-a456-426614174000'
const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174002'
const CREATED_AT = '2026-10-24T00:00:00.000Z'
const CLAIMED_AT = '2026-10-24T00:01:00.000Z'
const COMPLETED_AT = '2026-10-24T00:02:00.000Z'
const RETIRED_AT = '2026-10-24T00:03:00.000Z'
const SOURCE_SHA256 = 'c'.repeat(64)

function objectKey() {
  return `admin-preview/${PHOTO_ID}/v2/${ATTEMPT_ID}/preview.webp`
}

class SQLiteD1Statement {
  constructor(owner, sql, values = []) {
    this.owner = owner
    this.sql = sql
    this.values = values
  }

  bind(...values) {
    this.owner.bindCalls.push({ sql: this.sql, values })
    return new SQLiteD1Statement(this.owner, this.sql, values)
  }

  async first() {
    if (this.owner.failure !== null) throw this.owner.failure
    const row = this.owner.database.prepare(this.sql).get(...this.values) ?? null
    this.owner.lastRow = row
    return row
  }
}

class SQLiteD1Database {
  constructor(database) {
    this.database = database
    this.bindCalls = []
    this.preparedSql = []
    this.lastRow = null
    this.failure = null
  }

  prepare(sql) {
    this.preparedSql.push(sql)
    return new SQLiteD1Statement(this, sql)
  }
}

class MockD1Database {
  constructor(row, failure = null) {
    this.row = row
    this.failure = failure
    this.preparedSql = []
    this.bindCalls = []
  }

  prepare(sql) {
    this.preparedSql.push(sql)
    return {
      bind: (...values) => {
        this.bindCalls.push({ sql, values })
        return {
          first: async () => {
            if (this.failure !== null) throw this.failure
            return this.row
          },
        }
      },
    }
  }
}

async function fixture({ status = 'pending', current = 'none', photographerName = 'Photographer' } = {}) {
  const database = new DatabaseSync(':memory:')
  database.exec('PRAGMA foreign_keys = ON')
  database.exec(await readFile(new URL('../migrations/gallery/0001_gallery.sql', import.meta.url), 'utf8'))
  database.exec(await readFile(new URL('../migrations/gallery/0003_gallery_admin_preview_derivatives.sql', import.meta.url), 'utf8'))
  database.exec(await readFile(new URL('../migrations/gallery/0004_gallery_admin_preview_claimed_source.sql', import.meta.url), 'utf8'))
  database.prepare(`INSERT INTO gallery_submissions
    (id, source, status, draft_expires_at, expected_photo_count, created_at)
    VALUES (?, 'admin', 'pending', ?, 1, ?)`)
    .run(SUBMISSION_ID, '2026-10-25T00:00:00.000Z', CREATED_AT)
  database.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, original_object_key, original_sha256, original_mime_type,
    original_bytes, rejected_at, purge_after, created_at, updated_at
  ) VALUES (?, ?, 'pending', 0, 'upload-1', '2026-10-24', ?,
    ?, ?, 'image/jpeg', 1024, NULL, NULL, ?, ?)`)
    .run(PHOTO_ID, SUBMISSION_ID, photographerName,
      `originals/${PHOTO_ID}.jpg`, SOURCE_SHA256, CREATED_AT, CREATED_AT)
  if (current !== 'none') insertPending(database)
  if (['processing', 'ready', 'failed', 'retired-processing', 'retired-ready', 'retired-failed']
    .includes(current)) claim(database)
  if (current === 'ready' || current === 'retired-ready') completeReady(database)
  if (current === 'failed' || current === 'retired-failed') completeFailed(database)
  if (current.startsWith('retired-')) {
    retire(database, current === 'retired-pending' ? CLAIMED_AT
      : current === 'retired-processing' ? COMPLETED_AT : RETIRED_AT)
  }
  if (status !== 'pending') setPhotoStatus(database, status)
  const d1 = new SQLiteD1Database(database)
  return { database, d1, repository: new GalleryAdminPreviewRepository(d1) }
}

function insertPending(database) {
  database.prepare(`INSERT INTO gallery_admin_preview_derivatives (
    photo_id, version, status, revision, created_at, updated_at
  ) VALUES (?, 1, 'PENDING', 0, ?, ?)`)
    .run(PHOTO_ID, CREATED_AT, CREATED_AT)
}

function claim(database) {
  database.prepare(`UPDATE gallery_admin_preview_derivatives
    SET status = 'PROCESSING', version = 2, attempt_id = ?, object_key = ?,
        claimed_source_sha256 = ?, revision = revision + 1, updated_at = ?
    WHERE photo_id = ? AND status = 'PENDING' AND revision = 0`)
    .run(ATTEMPT_ID, objectKey(), SOURCE_SHA256, CLAIMED_AT, PHOTO_ID)
}

function completeReady(database) {
  database.prepare(`UPDATE gallery_admin_preview_derivatives
    SET status = 'READY', source_sha256 = ?, mime_type = 'image/webp',
        byte_length = 1024, width = 480, height = 320, completed_at = ?,
        updated_at = ?, revision = revision + 1
    WHERE photo_id = ? AND status = 'PROCESSING' AND revision = 1`)
    .run(SOURCE_SHA256, COMPLETED_AT, COMPLETED_AT, PHOTO_ID)
}

function completeFailed(database) {
  database.prepare(`UPDATE gallery_admin_preview_derivatives
    SET status = 'FAILED', error_code = 'WORKER_FAILED', updated_at = ?,
        revision = revision + 1
    WHERE photo_id = ? AND status = 'PROCESSING' AND revision = 1`)
    .run(COMPLETED_AT, PHOTO_ID)
}

function retire(database, updatedAt) {
  database.prepare(`UPDATE gallery_admin_preview_derivatives
    SET status = 'RETIRED', updated_at = ?, revision = revision + 1
    WHERE photo_id = ?`)
    .run(updatedAt, PHOTO_ID)
}

function setPhotoStatus(database, status) {
  if (status === 'rejected') {
    database.prepare(`UPDATE gallery_photos SET status = 'rejected', rejected_at = ?,
      purge_after = ?, updated_at = ? WHERE id = ?`)
      .run(COMPLETED_AT, '2026-11-24T00:00:00.000Z', COMPLETED_AT, PHOTO_ID)
    return
  }
  database.prepare('UPDATE gallery_photos SET status = ?, updated_at = ? WHERE id = ?')
    .run(status, COMPLETED_AT, PHOTO_ID)
}

function assertReadOnlySql(d1) {
  assert.ok(d1.preparedSql.length > 0)
  for (const sql of d1.preparedSql) {
    assert.match(sql, /^\s*SELECT\b/i)
    assert.doesNotMatch(sql, /SELECT\s+\*/i)
    assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i)
  }
}

async function readyProjection() {
  const value = await fixture({ current: 'ready' })
  try {
    assert.equal((await value.repository.getReadyPreviewForAdmin(PHOTO_ID)).kind, 'FOUND')
    return { ...value.d1.lastRow }
  } finally {
    value.database.close()
  }
}

async function stateProjection(current) {
  const value = await fixture({ current })
  try {
    assert.equal((await value.repository.getCurrentPreviewState(PHOTO_ID)).kind, 'FOUND')
    return { ...value.d1.lastRow }
  } finally {
    value.database.close()
  }
}

async function processingContextProjection() {
  const value = await fixture({ current: 'processing' })
  try {
    assert.equal((await value.repository.getPendingPhotoProcessingContext(PHOTO_ID)).kind, 'FOUND')
    return { ...value.d1.lastRow }
  } finally {
    value.database.close()
  }
}

async function assertIntegrity(promise) {
  await assert.rejects(promise, (error) =>
    error instanceof GalleryAdminPreviewRepositoryError
      && error.kind === 'DATA_INTEGRITY_FAILURE')
}

test('pending photo is found with internal source identity and no current row', async (context) => {
  const { database, d1, repository } = await fixture(); context.after(() => database.close())
  const result = await repository.getPendingPhotoForPreview(PHOTO_ID)
  assert.deepEqual(result, {
    kind: 'FOUND',
    source: {
      photoId: PHOTO_ID,
      photoStatus: 'pending',
      originalObjectKey: `originals/${PHOTO_ID}.jpg`,
      originalSha256: SOURCE_SHA256,
      originalMimeType: 'image/jpeg',
    },
    current: null,
  })
  assert.match(d1.preparedSql[0], /LEFT JOIN gallery_admin_preview_derivatives/)
  assert.match(d1.preparedSql[0], /photo\.status = 'pending'/)
  assert.deepEqual(d1.bindCalls[0].values, [PHOTO_ID])
  assertReadOnlySql(d1)
})

test('missing, approved, and rejected photos are not eligible for pending reads', async (context) => {
  const missing = await fixture(); context.after(() => missing.database.close())
  assert.deepEqual(
    await missing.repository.getPendingPhotoForPreview('photo_123e4567-e89b-42d3-a456-426614174099'),
    { kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' },
  )
  for (const status of ['approved', 'rejected']) {
    const value = await fixture({ status }); context.after(() => value.database.close())
    assert.deepEqual(await value.repository.getPendingPhotoForPreview(PHOTO_ID), {
      kind: 'NOT_FOUND_OR_NOT_ELIGIBLE',
    })
  }
})

test('current reconciliation reports no row and can inspect a non-pending READY row', async (context) => {
  const empty = await fixture(); context.after(() => empty.database.close())
  assert.deepEqual(await empty.repository.getCurrentPreviewState(PHOTO_ID), {
    kind: 'FOUND', photoStatus: 'pending', current: null,
  })

  const approved = await fixture({ status: 'approved', current: 'ready' })
  context.after(() => approved.database.close())
  const result = await approved.repository.getCurrentPreviewState(PHOTO_ID)
  assert.equal(result.kind, 'FOUND')
  assert.equal(result.photoStatus, 'approved')
  assert.equal(result.current.preview.photoStatus, 'approved')
  assert.equal(result.current.preview.status, 'READY')
  assertReadOnlySql(approved.d1)
})

test('admin READY read requires pending photo and returns no original identity or URL', async (context) => {
  const value = await fixture({ current: 'ready' }); context.after(() => value.database.close())
  const result = await value.repository.getReadyPreviewForAdmin(PHOTO_ID)
  assert.equal(result.kind, 'FOUND')
  assert.equal(result.revision, 2)
  assert.equal(result.preview.status, 'READY')
  assert.equal(result.preview.objectKey, objectKey())
  assert.equal(result.preview.sourceSha256, SOURCE_SHA256)
  assert.equal(result.preview.claimedSourceSha256, SOURCE_SHA256)
  assert.equal(Object.hasOwn(result, 'originalObjectKey'), false)
  assert.equal(Object.hasOwn(result.preview, 'originalObjectKey'), false)
  assert.equal(Object.hasOwn(result, 'url'), false)
  assert.match(value.d1.preparedSql[0], /INNER JOIN gallery_photos/)
  assert.match(value.d1.preparedSql[0], /current\.status = 'READY'/)
  assert.match(value.d1.preparedSql[0], /photo\.status = 'pending'/)
  assertReadOnlySql(value.d1)
})

test('admin READY read hides approved and rejected photos without original fallback', async (context) => {
  for (const status of ['approved', 'rejected']) {
    const value = await fixture({ status, current: 'ready' }); context.after(() => value.database.close())
    assert.deepEqual(await value.repository.getReadyPreviewForAdmin(PHOTO_ID), {
      kind: 'NOT_FOUND_OR_NOT_ELIGIBLE',
    })
  }
})

test('strict parser rejects malformed READY metadata and invalid revision', async () => {
  const valid = await readyProjection()
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...valid, current_width: 481,
  })).getReadyPreviewForAdmin(PHOTO_ID))
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...valid, current_revision: -1,
  })).getReadyPreviewForAdmin(PHOTO_ID))
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...valid, current_claimed_source_sha256: null,
  })).getReadyPreviewForAdmin(PHOTO_ID))
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...valid, current_claimed_source_sha256: 'A'.repeat(64),
  })).getReadyPreviewForAdmin(PHOTO_ID))
})

test('reachable non-retired states enforce exact version and revision semantics', async () => {
  const pending = await stateProjection('pending')
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...pending, current_revision: 1,
  })).getCurrentPreviewState(PHOTO_ID))

  const processing = await stateProjection('processing')
  for (const revision of [0, 2]) {
    await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
      ...processing, current_revision: revision,
    })).getCurrentPreviewState(PHOTO_ID))
  }

  const ready = await readyProjection()
  for (const revision of [0, 1]) {
    await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
      ...ready, current_revision: revision,
    })).getReadyPreviewForAdmin(PHOTO_ID))
  }
  assert.equal((await new GalleryAdminPreviewRepository(new MockD1Database(ready))
    .getReadyPreviewForAdmin(PHOTO_ID)).revision, 2)

  const failed = await stateProjection('failed')
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...failed, current_revision: 1,
  })).getCurrentPreviewState(PHOTO_ID))
  const failedResult = await new GalleryAdminPreviewRepository(new MockD1Database(failed))
    .getCurrentPreviewState(PHOTO_ID)
  assert.equal(failedResult.current.revision, 2)
  assert.equal(failedResult.current.history.putOutcome, 'UNKNOWN')
})

test('all four schema-reachable RETIRED source states are accepted', async () => {
  const expected = [
    ['retired-pending', 1, 1, null, null],
    ['retired-processing', 2, 2, 'RETIRED', 'UNKNOWN'],
    ['retired-ready', 2, 3, 'RETIRED', 'STORED'],
    ['retired-failed', 2, 3, 'RETIRED', 'UNKNOWN'],
  ]
  for (const [source, version, revision, historyStatus, putOutcome] of expected) {
    const value = await fixture({ current: source })
    try {
      const result = await value.repository.getCurrentPreviewState(PHOTO_ID)
      assert.equal(result.kind, 'FOUND')
      assert.equal(result.current.preview.status, 'RETIRED')
      assert.equal(result.current.preview.version, version)
      assert.equal(result.current.revision, revision)
      assert.equal(result.current.history?.attemptStatus ?? null, historyStatus)
      assert.equal(result.current.history?.putOutcome ?? null, putOutcome)
      assert.equal(result.current.preview.claimedSourceSha256,
        source === 'retired-pending' ? null : SOURCE_SHA256)
      assert.equal(result.current.history?.claimedSourceSha256 ?? null,
        source === 'retired-pending' ? null : SOURCE_SHA256)
    } finally {
      value.database.close()
    }
  }
})

test('unreachable RETIRED revision and preserved-history combinations fail closed', async () => {
  const pending = await stateProjection('retired-pending')
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...pending, current_revision: 2,
  })).getCurrentPreviewState(PHOTO_ID))

  const processing = await stateProjection('retired-processing')
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...processing, current_revision: 3,
  })).getCurrentPreviewState(PHOTO_ID))

  const ready = await stateProjection('retired-ready')
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...ready, history_put_outcome: 'UNKNOWN',
  })).getCurrentPreviewState(PHOTO_ID))

  const failed = await stateProjection('retired-failed')
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...failed, current_revision: 2,
  })).getCurrentPreviewState(PHOTO_ID))
})

test('Current and History status or READY put outcome mismatches fail closed', async () => {
  const ready = await readyProjection()
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...ready, history_attempt_status: 'PROCESSING', history_source_sha256: null,
    history_put_outcome: 'UNKNOWN', history_completed_at: null,
  })).getReadyPreviewForAdmin(PHOTO_ID))
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...ready, history_put_outcome: 'UNKNOWN',
  })).getReadyPreviewForAdmin(PHOTO_ID))
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...ready, history_claimed_source_sha256: 'd'.repeat(64),
  })).getReadyPreviewForAdmin(PHOTO_ID))
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...ready, history_claimed_source_sha256: null,
  })).getReadyPreviewForAdmin(PHOTO_ID))
})

test('strict parser rejects missing history and current/history identity mismatch', async () => {
  const valid = await readyProjection()
  const missing = { ...valid }
  for (const key of Object.keys(missing)) {
    if (key.startsWith('history_')) missing[key] = null
  }
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database(missing))
    .getReadyPreviewForAdmin(PHOTO_ID))
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...valid,
    history_attempt_id: 'attempt_123e4567-e89b-42d3-a456-426614174099',
  })).getReadyPreviewForAdmin(PHOTO_ID))
})

test('strict parser rejects invalid input identity, attempt identity, and timestamp', async () => {
  const database = new MockD1Database(null)
  await assertIntegrity(new GalleryAdminPreviewRepository(database)
    .getCurrentPreviewState('photo-not-canonical'))
  assert.equal(database.preparedSql.length, 0)

  const valid = await readyProjection()
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...valid, current_attempt_id: 'attempt-not-canonical',
  })).getReadyPreviewForAdmin(PHOTO_ID))
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...valid, current_updated_at: '2026-10-24T00:02:00Z',
  })).getReadyPreviewForAdmin(PHOTO_ID))
})

test('strict projection rejects missing fields, extra fields, accessors, and unusual prototypes', async () => {
  const valid = await readyProjection()
  const missing = { ...valid }
  delete missing.current_status
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database(missing))
    .getReadyPreviewForAdmin(PHOTO_ID))
  const missingClaimedSource = { ...valid }
  delete missingClaimedSource.current_claimed_source_sha256
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database(missingClaimedSource))
    .getReadyPreviewForAdmin(PHOTO_ID))
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...valid, unexpected: true,
  })).getReadyPreviewForAdmin(PHOTO_ID))
  const symbol = { ...valid }
  symbol[Symbol('unexpected')] = true
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database(symbol))
    .getReadyPreviewForAdmin(PHOTO_ID))

  const accessor = { ...valid }
  Object.defineProperty(accessor, 'current_status', { enumerable: true, get: () => 'READY' })
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database(accessor))
    .getReadyPreviewForAdmin(PHOTO_ID))
  const claimedAccessor = { ...valid }
  Object.defineProperty(claimedAccessor, 'current_claimed_source_sha256', {
    enumerable: true, get: () => SOURCE_SHA256,
  })
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database(claimedAccessor))
    .getReadyPreviewForAdmin(PHOTO_ID))
  const unusual = Object.assign(Object.create({ inherited: true }), valid)
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database(unusual))
    .getReadyPreviewForAdmin(PHOTO_ID))
})

test('internal reconciliation rejects an unknown photo status from a malformed D1 row', async () => {
  const valid = await readyProjection()
  await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
    ...valid, photo_status: 'not-a-gallery-status',
  })).getCurrentPreviewState(PHOTO_ID))
})

test('D1 read exceptions are classified as READ_UNAVAILABLE, never not committed', async () => {
  const cause = new Error('simulated read failure')
  const repository = new GalleryAdminPreviewRepository(new MockD1Database(null, cause))
  await assert.rejects(repository.getCurrentPreviewState(PHOTO_ID), (error) =>
    error instanceof GalleryAdminPreviewRepositoryError
      && error.kind === 'READ_UNAVAILABLE'
      && error.cause === cause)
})

test('all repository operations remain D1 read-only and expose no R2 dependency', async (context) => {
  const value = await fixture({ current: 'ready' }); context.after(() => value.database.close())
  await value.repository.getPendingPhotoForPreview(PHOTO_ID)
  await value.repository.getCurrentPreviewState(PHOTO_ID)
  await value.repository.getReadyPreviewForAdmin(PHOTO_ID)
  assertReadOnlySql(value.d1)
  await value.repository.getPendingPhotoProcessingContext(PHOTO_ID)
  assert.equal(value.d1.preparedSql.length, 4)
  assert.equal(JSON.stringify(value.repository).includes('R2'), false)
})

test('processing context uses one authoritative SELECT and feeds the existing Session validator', async (context) => {
  const value = await fixture({ current: 'processing', photographerName: '攝影者・フォトグラファー 📷' })
  context.after(() => value.database.close())
  const result = await value.repository.getPendingPhotoProcessingContext(PHOTO_ID)
  assert.equal(result.kind, 'FOUND')
  assert.equal(result.photographerName, '攝影者・フォトグラファー 📷')
  assert.equal(createGalleryAdminPreviewProcessingSession(result.preview).claim.attemptId, ATTEMPT_ID)
  assert(Object.isFrozen(result) && Object.isFrozen(result.preview)
    && Object.isFrozen(result.preview.source) && Object.isFrozen(result.preview.current)
    && Object.isFrozen(result.preview.current.history))
  assert.deepEqual(value.d1.bindCalls.at(-1).values, [PHOTO_ID])
  assertReadOnlySql(value.d1)
})

test('processing context accepts an explicit anonymous credit and valid Unicode names', async () => {
  for (const photographerName of ['匿名', '中文と日本語', '📷'.repeat(100)]) {
    const value = await fixture({ current: 'processing', photographerName })
    try {
      const result = await value.repository.getPendingPhotoProcessingContext(PHOTO_ID)
      assert.equal(result.kind, 'FOUND')
      assert.equal(result.photographerName, photographerName)
    } finally {
      value.database.close()
    }
  }
})

test('processing context rejects malformed photographer names from hostile D1 rows', async () => {
  const valid = await processingContextProjection()
  for (const photographerName of ['', ' padded ', 'bad\u0000name', '\ud800', '📷'.repeat(101)]) {
    await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database({
      ...valid, photographer_name: photographerName,
    })).getPendingPhotoProcessingContext(PHOTO_ID))
  }
})

test('processing context hides missing parents, non-pending photos, and non-PROCESSING states', async () => {
  const missingParent = await fixture({ current: 'processing' })
  try {
    missingParent.database.exec('PRAGMA foreign_keys = OFF')
    missingParent.database.prepare('DELETE FROM gallery_submissions WHERE id = ?').run(SUBMISSION_ID)
    assert.deepEqual(await missingParent.repository.getPendingPhotoProcessingContext(PHOTO_ID), {
      kind: 'NOT_FOUND_OR_NOT_ELIGIBLE',
    })
  } finally {
    missingParent.database.close()
  }
  for (const options of [
    { status: 'approved', current: 'processing' },
    { status: 'rejected', current: 'processing' },
    { current: 'failed' },
    { current: 'retired-processing' },
  ]) {
    const value = await fixture(options)
    try {
      assert.deepEqual(await value.repository.getPendingPhotoProcessingContext(PHOTO_ID), {
        kind: 'NOT_FOUND_OR_NOT_ELIGIBLE',
      })
    } finally {
      value.database.close()
    }
  }
})

test('processing context parser rejects relationship, History, SHA, and state mismatches', async () => {
  const valid = await processingContextProjection()
  const hostileRows = [
    { ...valid, submission_id: 'submission_123e4567-e89b-42d3-a456-426614174099' },
    { ...valid, photo_submission_id: 'submission_123e4567-e89b-42d3-a456-426614174099' },
    { ...valid, current_claimed_source_sha256: 'd'.repeat(64) },
    { ...valid, history_attempt_id: 'attempt_123e4567-e89b-42d3-a456-426614174099' },
    { ...valid, history_put_outcome: 'STORED' },
    { ...valid, current_status: 'FAILED' },
  ]
  const missingHistory = { ...valid }
  for (const key of Object.keys(missingHistory).filter((key) => key.startsWith('history_'))) missingHistory[key] = null
  hostileRows.push(missingHistory)
  for (const row of hostileRows) {
    await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database(row))
      .getPendingPhotoProcessingContext(PHOTO_ID))
  }
})

test('processing context strict projection rejects hostile row shapes and Proxy TOCTOU', async () => {
  const valid = await processingContextProjection()
  const rows = []
  const extra = { ...valid, extra: true }; rows.push(extra)
  const missing = { ...valid }; delete missing.photographer_name; rows.push(missing)
  const symbol = { ...valid }; symbol[Symbol('unsafe')] = true; rows.push(symbol)
  const accessor = { ...valid }
  Object.defineProperty(accessor, 'photographer_name', { enumerable: true, get: () => 'Photographer' })
  rows.push(accessor)
  rows.push(Object.assign(Object.create({ inherited: true }), valid))
  rows.push(new Proxy(valid, { ownKeys() { throw new Error('hostile') } }))
  for (const row of rows) {
    await assertIntegrity(new GalleryAdminPreviewRepository(new MockD1Database(row))
      .getPendingPhotoProcessingContext(PHOTO_ID))
  }

  const propertyReads = []
  const proxy = new Proxy(valid, {
    get(target, property, receiver) {
      propertyReads.push(property)
      return Reflect.get(target, property, receiver)
    },
  })
  const result = await new GalleryAdminPreviewRepository(new MockD1Database(proxy))
    .getPendingPhotoProcessingContext(PHOTO_ID)
  assert.equal(result.kind, 'FOUND')
  assert(propertyReads.length > 0)
  assert(propertyReads.every((property) => property === 'then'))
})

test('processing context snapshots are detached from later D1 row mutation', async () => {
  const row = await processingContextProjection()
  const result = await new GalleryAdminPreviewRepository(new MockD1Database(row))
    .getPendingPhotoProcessingContext(PHOTO_ID)
  assert.equal(result.kind, 'FOUND')
  row.photographer_name = 'Changed'
  row.current_attempt_id = 'attempt_123e4567-e89b-42d3-a456-426614174099'
  assert.equal(result.photographerName, 'Photographer')
  assert.equal(result.preview.current.preview.attemptId, ATTEMPT_ID)
})

test('processing context read failures remain READ_UNAVAILABLE', async () => {
  const cause = new Error('processing context read failed')
  const repository = new GalleryAdminPreviewRepository(new MockD1Database(null, cause))
  await assert.rejects(repository.getPendingPhotoProcessingContext(PHOTO_ID), (error) =>
    error instanceof GalleryAdminPreviewRepositoryError
      && error.kind === 'READ_UNAVAILABLE'
      && error.cause === cause)
})
