import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import {
  GalleryAdminProcessingFailedPhotoRepository,
  GalleryAdminProcessingFailedPhotoRepositoryError,
} from '../gallery-preview/functions/_lib/galleryAdminProcessingFailedPhotoRepository.ts'

const SUBMISSION_ID = 'submission_00000000-0000-4000-8000-000000000001'
const ids = Array.from({ length: 55 }, (_, index) =>
  `photo_00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`)

class SQLiteD1Statement {
  constructor(owner, sql, values = []) { this.owner = owner; this.sql = sql; this.values = values }
  bind(...values) { this.owner.bindCalls.push({ sql: this.sql, values }); return new SQLiteD1Statement(this.owner, this.sql, values) }
  async all() {
    if (this.owner.failure) throw this.owner.failure
    return { results: this.owner.database.prepare(this.sql).all(...this.values), success: true }
  }
}

class SQLiteD1Database {
  constructor(database) { this.database = database; this.bindCalls = []; this.failure = null }
  prepare(sql) { this.lastSql = sql; return new SQLiteD1Statement(this, sql) }
}

async function fixture() {
  const database = new DatabaseSync(':memory:')
  database.exec('PRAGMA foreign_keys = ON')
  database.exec(await readFile(new URL('../migrations/gallery/0001_gallery.sql', import.meta.url), 'utf8'))
  database.prepare(`INSERT INTO gallery_submissions
    (id, source, status, draft_expires_at, expected_photo_count, created_at)
    VALUES (?, 'admin', 'pending', ?, 1, ?)`).run(
    SUBMISSION_ID, '2026-10-25T00:00:00.000Z', '2026-10-20T00:00:00.000Z')
  const d1 = new SQLiteD1Database(database)
  return { database, d1, repository: new GalleryAdminProcessingFailedPhotoRepository(d1) }
}

function insertPhoto(database, index, status = 'processing_failed', createdAt = `2026-10-20T00:00:${String(index).padStart(2, '0')}.000Z`) {
  database.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, stadium, description, original_object_key, original_sha256,
    original_mime_type, original_bytes, processing_error_code, rejected_at, purge_after, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, '2026-10-20', 'Photographer', NULL, NULL, ?, ?,
    'image/jpeg', 100, ?, ?, ?, ?, ?)`)
    .run(ids[index], SUBMISSION_ID, status, index, `upload-${index}`, `original/${index}`, 'a'.repeat(64),
      status === 'processing_failed' ? 'IMAGE_PROCESSING_FAILED' : null,
      status === 'rejected' ? '2026-10-21T00:00:00.000Z' : null,
      status === 'rejected' ? '2026-11-21T00:00:00.000Z' : null,
      createdAt, '2026-10-21T00:00:00.000Z')
}

test('reader uses a fixed processing_failed filter, safe projection, ascending order, and bind parameters', async (context) => {
  const { database, d1, repository } = await fixture(); context.after(() => database.close())
  insertPhoto(database, 0, 'pending'); insertPhoto(database, 1, 'approved'); insertPhoto(database, 2, 'hidden')
  insertPhoto(database, 3, 'rejected'); insertPhoto(database, 4)
  const page = await repository.listProcessingFailedPhotos()
  assert.deepEqual(page, { photos: [{ photoId: ids[4], status: 'processing_failed', takenDate: '2026-10-20',
    photographerName: 'Photographer', stadium: null, description: null,
    createdAt: '2026-10-20T00:00:04.000Z', updatedAt: '2026-10-21T00:00:00.000Z',
    processingErrorCode: 'IMAGE_PROCESSING_FAILED' }], hasMore: false })
  assert.match(d1.lastSql, /WHERE status = 'processing_failed'/u)
  assert.match(d1.lastSql, /ORDER BY created_at ASC, id ASC/u)
  assert.doesNotMatch(d1.lastSql, /SELECT\s+\*/iu)
  assert.deepEqual(d1.bindCalls.at(-1).values, [null, null, null, null, 21])
})

test('default, maximum, and limit-plus-one pagination are enforced', async (context) => {
  const { database, d1, repository } = await fixture(); context.after(() => database.close())
  for (let index = 0; index < 55; index += 1) insertPhoto(database, index)
  assert.equal((await repository.listProcessingFailedPhotos()).photos.length, 20)
  assert.equal(d1.bindCalls.at(-1).values.at(-1), 21)
  const maximum = await repository.listProcessingFailedPhotos({ limit: 50 })
  assert.equal(maximum.photos.length, 50); assert.equal(maximum.hasMore, true)
  await assert.rejects(repository.listProcessingFailedPhotos({ limit: 51 }), GalleryAdminProcessingFailedPhotoRepositoryError)
})

test('keyset pagination uses photoId as a stable tie-breaker for an unchanged result set', async (context) => {
  const { database, repository } = await fixture(); context.after(() => database.close())
  const tied = '2026-10-20T00:00:00.000Z'
  for (let index = 0; index < 7; index += 1) insertPhoto(database, index, 'processing_failed', tied)
  const seen = []
  let cursor = null
  do {
    const page = await repository.listProcessingFailedPhotos({ cursor, limit: 2 })
    seen.push(...page.photos.map((photo) => photo.photoId))
    const last = page.photos.at(-1)
    cursor = page.hasMore ? { createdAt: last.createdAt, photoId: last.photoId } : null
  } while (cursor)
  assert.deepEqual(seen, ids.slice(0, 7)); assert.equal(new Set(seen).size, 7)
})

test('cursor is parameterized and malformed rows or D1 failures fail closed', async (context) => {
  const { database, d1, repository } = await fixture(); context.after(() => database.close())
  insertPhoto(database, 0)
  const cursor = { createdAt: '2026-10-19T00:00:00.000Z', photoId: ids[0] }
  await repository.listProcessingFailedPhotos({ cursor, limit: 10 })
  assert.equal(d1.lastSql.includes(cursor.photoId), false)
  await assert.rejects(repository.listProcessingFailedPhotos({
    cursor: { createdAt: "2026-10-19T00:00:00.000Z' OR 1=1 --", photoId: ids[0] }, limit: 10,
  }), GalleryAdminProcessingFailedPhotoRepositoryError)
  const malformed = new GalleryAdminProcessingFailedPhotoRepository({ prepare: () => ({
    bind: () => ({ all: async () => ({ results: [{ id: ids[0] }] }) }),
  }) })
  await assert.rejects(malformed.listProcessingFailedPhotos(), GalleryAdminProcessingFailedPhotoRepositoryError)
  d1.failure = new Error('private SQL failure')
  await assert.rejects(repository.listProcessingFailedPhotos(), (error) =>
    error instanceof GalleryAdminProcessingFailedPhotoRepositoryError && error.code === 'DATABASE')
})

test('processingErrorCode is nullable but rejects raw exception text or unsafe values', async () => {
  const base = { id: ids[0], status: 'processing_failed', taken_date: '2026-10-20',
    photographer_name: 'Photographer', stadium: null, description: null,
    created_at: '2026-10-20T00:00:00.000Z', updated_at: '2026-10-21T00:00:00.000Z' }
  for (const code of [null, 'UNEXPECTED_ERROR']) {
    const repository = new GalleryAdminProcessingFailedPhotoRepository({ prepare: () => ({
      bind: () => ({ all: async () => ({ results: [{ ...base, processing_error_code: code }] }) }),
    }) })
    assert.equal((await repository.listProcessingFailedPhotos()).photos[0].processingErrorCode, code)
  }
  for (const code of ['private stack trace', 'ERROR\nsecret', 'A'.repeat(65)]) {
    const repository = new GalleryAdminProcessingFailedPhotoRepository({ prepare: () => ({
      bind: () => ({ all: async () => ({ results: [{ ...base, processing_error_code: code }] }) }),
    }) })
    await assert.rejects(repository.listProcessingFailedPhotos(), GalleryAdminProcessingFailedPhotoRepositoryError)
  }
})
