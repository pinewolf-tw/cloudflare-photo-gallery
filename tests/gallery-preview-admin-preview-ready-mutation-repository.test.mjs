import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import {
  GALLERY_ADMIN_PREVIEW_READY_SQL,
  createGalleryAdminPreviewReadyMutationRepository,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewReadyMutationRepository.ts'
import { GalleryAdminPreviewRepository } from '../gallery-preview/functions/_lib/galleryAdminPreviewRepository.ts'

const SUBMISSION_ID = 'submission_123e4567-e89b-42d3-a456-426614174000'
const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174002'
const COMPETING_ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174003'
const CREATED_AT = '2026-10-25T00:00:00.000Z'
const CLAIMED_AT = '2026-10-25T00:01:00.000Z'
const READY_AT = '2026-10-25T00:02:00.000Z'
const SOURCE_SHA = 'a'.repeat(64)
const THUMBNAIL_SHA = 'b'.repeat(64)
const OBJECT_KEY = `admin-preview/${PHOTO_ID}/v2/${ATTEMPT_ID}/preview.webp`

const migrations = await Promise.all([
  '0001_gallery.sql', '0003_gallery_admin_preview_derivatives.sql',
  '0004_gallery_admin_preview_claimed_source.sql',
].map((name) => readFile(new URL(`../migrations/gallery/${name}`, import.meta.url), 'utf8')))

class SQLiteStatement {
  constructor(owner, sql, values = []) {
    this.owner = owner
    this.sql = sql
    this.values = values
  }

  bind(...values) {
    return new SQLiteStatement(this.owner, this.sql, values)
  }

  async first() {
    if (this.owner.readFailure) throw new Error('read unavailable')
    const row = this.owner.database.prepare(this.sql).get(...this.values) ?? null
    return this.owner.transform ? this.owner.transform(row) : row
  }

  async run() {
    this.owner.dispatches++
    if (this.owner.mode === 'throw-before') throw new Error('before commit')
    let changes
    try {
      changes = Number(this.owner.database.prepare(this.sql).run(...this.values).changes)
    } catch (error) {
      this.owner.lastRunError = error
      throw error
    }
    if (this.owner.mode === 'commit-then-throw') throw new Error('after commit')
    if (this.owner.mode === 'malformed') return { meta: { changes: Number.NaN } }
    return { meta: { changes } }
  }
}

class SQLiteD1 {
  constructor(database) {
    this.database = database
    this.mode = 'normal'
    this.readFailure = false
    this.transform = null
    this.dispatches = 0
    this.lastRunError = null
    this.sql = []
  }

  prepare(sql) {
    this.sql.push(sql)
    return new SQLiteStatement(this, sql)
  }
}

function publication(overrides = {}) {
  return {
    outcome: 'PUT_CONFIRMED', confirmationPath: 'PUT_RESPONSE_AND_EXACT_READBACK',
    effectConfirmed: true, photoId: PHOTO_ID, version: 2, revision: 1,
    attemptId: ATTEMPT_ID, exactObjectKey: OBJECT_KEY, photographerName: '攝影者',
    thumbnailSha256: THUMBNAIL_SHA,
    thumbnail: { bytes: new ArrayBuffer(1024), byteLength: 1024, mimeType: 'image/webp', width: 480, height: 320 },
    finalSession: {
      revision: 1,
      source: { photoId: PHOTO_ID, photoStatus: 'pending', originalObjectKey: `originals/${PHOTO_ID}.jpg`,
        originalSha256: SOURCE_SHA, originalMimeType: 'image/jpeg' },
      claim: { photoId: PHOTO_ID, expectedCreatedAt: CREATED_AT, attemptId: ATTEMPT_ID,
        exactObjectKey: OBJECT_KEY, claimedSourceSha256: SOURCE_SHA, updatedAt: CLAIMED_AT },
    },
    ...overrides,
  }
}

function fixture({ attemptId = ATTEMPT_ID } = {}) {
  const database = new DatabaseSync(':memory:')
  database.exec('PRAGMA foreign_keys = ON')
  for (const migration of migrations) database.exec(migration)
  database.prepare(`INSERT INTO gallery_submissions
    (id, source, status, draft_expires_at, expected_photo_count, created_at)
    VALUES (?, 'admin', 'pending', ?, 1, ?)`)
    .run(SUBMISSION_ID, '2026-10-26T00:00:00.000Z', CREATED_AT)
  database.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, original_object_key, original_sha256, original_mime_type,
    original_bytes, rejected_at, purge_after, created_at, updated_at
  ) VALUES (?, ?, 'pending', 0, 'upload-1', '2026-10-25', '攝影者', ?, ?,
    'image/jpeg', 1024, NULL, NULL, ?, ?)`)
    .run(PHOTO_ID, SUBMISSION_ID, `originals/${PHOTO_ID}.jpg`, SOURCE_SHA, CREATED_AT, CREATED_AT)
  database.prepare(`INSERT INTO gallery_admin_preview_derivatives
    (photo_id, version, status, revision, created_at, updated_at)
    VALUES (?, 1, 'PENDING', 0, ?, ?)`).run(PHOTO_ID, CREATED_AT, CREATED_AT)
  database.prepare(`UPDATE gallery_admin_preview_derivatives
    SET status = 'PROCESSING', version = 2, attempt_id = ?, object_key = ?,
        claimed_source_sha256 = ?, revision = 1, updated_at = ?
    WHERE photo_id = ?`).run(
      attemptId,
      `admin-preview/${PHOTO_ID}/v2/${attemptId}/preview.webp`,
      SOURCE_SHA,
      CLAIMED_AT,
      PHOTO_ID,
    )
  const d1 = new SQLiteD1(database)
  const reader = new GalleryAdminPreviewRepository(d1)
  const repository = createGalleryAdminPreviewReadyMutationRepository({ database: d1, reader, now: () => READY_AT })
  return { database, d1, repository }
}

test('real SQLite READY CAS atomically updates exact Current and History', async () => {
  const value = fixture()
  const result = await value.repository.complete(publication())
  assert.deepEqual(result, { outcome: 'READY_CONFIRMED', readyConfirmed: true, safeRetry: 'FORBIDDEN', cleanupAllowed: false })
  const current = value.database.prepare('SELECT * FROM gallery_admin_preview_derivatives WHERE photo_id = ?').get(PHOTO_ID)
  const history = value.database.prepare('SELECT * FROM gallery_admin_preview_attempts WHERE photo_id = ?').get(PHOTO_ID)
  assert.equal(current.status, 'READY')
  assert.equal(current.revision, 2)
  assert.equal(current.source_sha256, SOURCE_SHA)
  assert.equal(current.updated_at, READY_AT)
  assert.equal(current.completed_at, READY_AT)
  assert.equal(history.attempt_status, 'READY')
  assert.equal(history.put_outcome, 'STORED')
  assert.equal(history.source_sha256, SOURCE_SHA)
  assert.equal(value.d1.dispatches, 1)
  assert.equal(value.d1.sql.filter((sql) => sql.includes('UPDATE gallery_admin_preview_derivatives')).length, 1)
})

test('fixed SQL includes complete Photo, Current, and matching History fencing', () => {
  for (const fragment of [
    "photo.status = 'pending'", 'photo.original_sha256 = current.claimed_source_sha256',
    "current.status = 'PROCESSING'", 'current.version = 2', 'current.revision = 1',
    "history.attempt_status = 'PROCESSING'", "history.put_outcome = 'UNKNOWN'",
    'history.updated_at = history.created_at', 'history.completed_at IS NULL',
  ]) assert.match(GALLERY_ADMIN_PREVIEW_READY_SQL, new RegExp(fragment.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')))
})

test('commit-then-throw confirms exact READY through authoritative reread', async () => {
  const value = fixture()
  value.d1.mode = 'commit-then-throw'
  assert.equal((await value.repository.complete(publication())).outcome, 'READY_CONFIRMED')
  assert.equal(value.d1.dispatches, 1)
})

test('completion History trigger ABORT rolls back the actual READY Repository statement', async () => {
  const value = fixture()
  const currentBefore = value.database.prepare(
    'SELECT * FROM gallery_admin_preview_derivatives WHERE photo_id = ?',
  ).get(PHOTO_ID)
  const historyBefore = value.database.prepare(
    'SELECT * FROM gallery_admin_preview_attempts WHERE photo_id = ?',
  ).get(PHOTO_ID)
  value.database.exec(`CREATE TRIGGER test_ready_history_update_abort
    BEFORE UPDATE OF attempt_status ON gallery_admin_preview_attempts
    WHEN NEW.attempt_status = 'READY'
    BEGIN SELECT RAISE(ABORT, 'test READY history update abort'); END`)

  const result = await value.repository.complete(publication())

  assert.equal(value.d1.dispatches, 1)
  assert.equal(value.d1.sql.filter((sql) => sql === GALLERY_ADMIN_PREVIEW_READY_SQL).length, 1)
  assert.match(String(value.d1.lastRunError), /test READY history update abort/u)
  assert.deepEqual(value.database.prepare(
    'SELECT * FROM gallery_admin_preview_derivatives WHERE photo_id = ?',
  ).get(PHOTO_ID), currentBefore)
  assert.deepEqual(value.database.prepare(
    'SELECT * FROM gallery_admin_preview_attempts WHERE photo_id = ?',
  ).get(PHOTO_ID), historyBefore)
  assert.deepEqual(result, {
    outcome: 'D1_OUTCOME_UNKNOWN',
    readyConfirmed: false,
    safeRetry: 'FORBIDDEN',
    cleanupAllowed: false,
  })
})

test('canonical stale attempt and key cannot overwrite a competing PROCESSING attempt', async () => {
  const value = fixture({ attemptId: COMPETING_ATTEMPT_ID })
  const competingKey = `admin-preview/${PHOTO_ID}/v2/${COMPETING_ATTEMPT_ID}/preview.webp`

  const result = await value.repository.complete(publication())

  const current = value.database.prepare(
    'SELECT * FROM gallery_admin_preview_derivatives WHERE photo_id = ?',
  ).get(PHOTO_ID)
  const history = value.database.prepare(
    'SELECT * FROM gallery_admin_preview_attempts WHERE photo_id = ?',
  ).get(PHOTO_ID)
  assert.equal(value.d1.dispatches, 1)
  assert.equal(current.status, 'PROCESSING')
  assert.equal(current.attempt_id, COMPETING_ATTEMPT_ID)
  assert.equal(current.object_key, competingKey)
  assert.equal(history.attempt_status, 'PROCESSING')
  assert.equal(history.attempt_id, COMPETING_ATTEMPT_ID)
  assert.equal(history.exact_object_key, competingKey)
  assert.deepEqual(result, {
    outcome: 'STATE_CHANGED',
    readyConfirmed: false,
    safeRetry: 'FORBIDDEN',
    cleanupAllowed: false,
  })
})

test('throw-before-commit and remaining PROCESSING stay outcome unknown without retry', async () => {
  const value = fixture()
  value.d1.mode = 'throw-before'
  assert.equal((await value.repository.complete(publication())).outcome, 'D1_OUTCOME_UNKNOWN')
  assert.equal(value.d1.dispatches, 1)
})

test('CAS zero-row after concurrent FAILED or RETIRED is STATE_CHANGED', async () => {
  for (const terminal of ['FAILED', 'RETIRED']) {
    const value = fixture()
    if (terminal === 'FAILED') {
      value.database.prepare(`UPDATE gallery_admin_preview_derivatives SET status = 'FAILED',
        error_code = 'PROCESSING_FAILED', revision = 2, updated_at = ? WHERE photo_id = ?`)
        .run(READY_AT, PHOTO_ID)
    } else {
      value.database.prepare(`UPDATE gallery_admin_preview_derivatives SET status = 'RETIRED',
        revision = 2, updated_at = ? WHERE photo_id = ?`).run(READY_AT, PHOTO_ID)
    }
    assert.equal((await value.repository.complete(publication())).outcome, 'STATE_CHANGED')
    assert.equal(value.d1.dispatches, 1)
  }
})

test('concurrent exact READY is confirmed by authoritative read-back without overwrite', async () => {
  const value = fixture()
  value.database.prepare(`UPDATE gallery_admin_preview_derivatives
    SET status = 'READY', source_sha256 = ?, mime_type = 'image/webp', byte_length = 1024,
        width = 480, height = 320, revision = 2, updated_at = ?, completed_at = ?
    WHERE photo_id = ?`).run(SOURCE_SHA, READY_AT, READY_AT, PHOTO_ID)
  assert.equal((await value.repository.complete(publication())).outcome, 'READY_CONFIRMED')
  assert.equal(value.d1.dispatches, 1)
})

test('Photo status race produces zero rows and remains outcome unknown', async () => {
  const value = fixture()
  value.database.prepare("UPDATE gallery_photos SET status = 'approved' WHERE id = ?").run(PHOTO_ID)
  assert.equal((await value.repository.complete(publication())).outcome, 'D1_OUTCOME_UNKNOWN')
  assert.equal(value.database.prepare('SELECT status FROM gallery_admin_preview_derivatives WHERE photo_id = ?').get(PHOTO_ID).status, 'PROCESSING')
})

test('malformed Current or History read-back is DATA_INTEGRITY_FAILURE', async () => {
  const value = fixture()
  value.d1.mode = 'throw-before'
  const realReader = new GalleryAdminPreviewRepository(value.d1)
  const reader = {
    getCurrentPreviewState: async (photoId) => {
      const read = await realReader.getCurrentPreviewState(photoId)
      return { ...read, current: { ...read.current, history: { ...read.current.history, putOutcome: 'STORED' } } }
    },
  }
  const repository = createGalleryAdminPreviewReadyMutationRepository({ database: value.d1, reader, now: () => READY_AT })
  assert.equal((await repository.complete(publication())).outcome, 'DATA_INTEGRITY_FAILURE')
})

test('read-back unavailable never confirms READY after dispatch', async () => {
  const value = fixture()
  value.d1.readFailure = true
  assert.equal((await value.repository.complete(publication())).outcome, 'D1_OUTCOME_UNKNOWN')
})

test('malformed affected-row metadata defers to exact authoritative committed read-back', async () => {
  const value = fixture()
  value.d1.mode = 'malformed'
  assert.equal((await value.repository.complete(publication())).outcome, 'READY_CONFIRMED')
  assert.equal(value.database.prepare('SELECT status FROM gallery_admin_preview_derivatives WHERE photo_id = ?').get(PHOTO_ID).status, 'READY')
})

test('malformed affected-row metadata remains fail-closed when committed read-back mismatches', async () => {
  const value = fixture()
  value.d1.mode = 'malformed'
  value.d1.transform = (row) => row?.current_status === 'READY'
    ? { ...row, current_width: row.current_width + 1 }
    : row
  assert.equal((await value.repository.complete(publication())).outcome, 'DATA_INTEGRITY_FAILURE')
  assert.equal(value.database.prepare('SELECT status FROM gallery_admin_preview_derivatives WHERE photo_id = ?').get(PHOTO_ID).status, 'READY')
})

test('trusted clock failure, rollback, or malformed publication never dispatches', async () => {
  const value = fixture()
  const brokenClock = createGalleryAdminPreviewReadyMutationRepository({
    database: value.d1,
    reader: new GalleryAdminPreviewRepository(value.d1),
    now: () => { throw new Error('clock') },
  })
  assert.equal((await brokenClock.complete(publication())).outcome, 'NOT_STARTED')
  assert.equal((await value.repository.complete(publication({ attemptId: 'wrong' }))).outcome, 'NOT_STARTED')
  assert.equal((await value.repository.complete(publication({
    finalSession: { ...publication().finalSession, claim: {
      ...publication().finalSession.claim, claimedSourceSha256: 'c'.repeat(64),
    } },
  }))).outcome, 'NOT_STARTED')
  assert.equal(value.d1.dispatches, 0)
})

test('thumbnail SHA is not substituted for the claimed original source SHA', async () => {
  const value = fixture()
  await value.repository.complete(publication())
  const current = value.database.prepare('SELECT source_sha256 FROM gallery_admin_preview_derivatives WHERE photo_id = ?').get(PHOTO_ID)
  assert.equal(current.source_sha256, SOURCE_SHA)
  assert.notEqual(current.source_sha256, THUMBNAIL_SHA)
})
