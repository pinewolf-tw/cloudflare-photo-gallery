import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import {
  GalleryAdminPendingPhotoRepository,
  GalleryAdminPendingPhotoRepositoryError,
} from '../gallery-preview/functions/_lib/galleryAdminPendingPhotoRepository.ts'

const SUBMISSION_ID = 'submission_00000000-0000-4000-8000-000000000001'
const ids = Array.from({ length: 55 }, (_, index) =>
  `photo_00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`)

class SQLiteD1Statement {
  constructor(owner, sql, values = []) { this.owner = owner; this.sql = sql; this.values = values }
  bind(...values) {
    this.owner.bindCalls.push({ sql: this.sql, values })
    return new SQLiteD1Statement(this.owner, this.sql, values)
  }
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
  const migrations = new URL('../migrations/gallery/', import.meta.url)
  for (const file of (await readdir(migrations)).sort()) database.exec(await readFile(new URL(file,migrations),'utf8'))
  database.prepare(`INSERT INTO gallery_submissions
    (id, source, status, draft_expires_at, expected_photo_count, created_at)
    VALUES (?, 'admin', 'pending', ?, 1, ?)`).run(
    SUBMISSION_ID, '2026-10-25T00:00:00.000Z', '2026-10-24T00:00:00.000Z',
  )
  const d1 = new SQLiteD1Database(database)
  return { database, d1, repository: new GalleryAdminPendingPhotoRepository(d1) }
}

function insertPhoto(database, index, status = 'pending', createdAt = `2026-10-24T00:00:${String(index).padStart(2, '0')}.000Z`) {
  database.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, stadium, description, original_object_key, original_sha256,
    original_mime_type, original_bytes, rejected_at, purge_after, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, '2026-10-20', '攝影者', NULL, NULL, ?, ?, 'image/jpeg', 100, ?, ?, ?, ?)`)
    .run(ids[index], SUBMISSION_ID, status, index, `upload-${index}`, `original/${index}`, 'a'.repeat(64),
      status === 'rejected' ? createdAt : null,
      status === 'rejected' ? '2026-11-24T00:00:00.000Z' : null,
      createdAt, createdAt)
}

test('repository uses the real 0001 schema, fixed pending filter, safe projection, and bind parameters', async (context) => {
  const { database, d1, repository } = await fixture(); context.after(() => database.close())
  insertPhoto(database, 0, 'approved'); insertPhoto(database, 1, 'rejected'); insertPhoto(database, 2, 'hidden')
  insertPhoto(database, 3, 'pending')
  const page = await repository.listPendingPhotos()
  assert.deepEqual(page, { photos: [{
    photoId: ids[3], submissionId: SUBMISSION_ID, status: 'pending', takenDate: '2026-10-20',
    photographerName: '攝影者', stadium: null, description: null,
    createdAt: '2026-10-24T00:00:03.000Z',
  }], hasMore: false })
  assert.match(d1.lastSql, /WHERE status = 'pending'/)
  assert.match(d1.lastSql, /ORDER BY created_at ASC, id ASC/)
  assert.doesNotMatch(d1.lastSql, /SELECT\s+\*/i)
  assert.deepEqual(d1.bindCalls.at(-1).values, [null, null, null, null, 26])
})

test('default, maximum, and limit-plus-one pagination are enforced', async (context) => {
  const { database, d1, repository } = await fixture(); context.after(() => database.close())
  for (let index = 0; index < 55; index += 1) insertPhoto(database, index)
  const first = await repository.listPendingPhotos()
  assert.equal(first.photos.length, 25); assert.equal(first.hasMore, true)
  assert.equal(d1.bindCalls.at(-1).values.at(-1), 26)
  const maximum = await repository.listPendingPhotos({ limit: 50 })
  assert.equal(maximum.photos.length, 50); assert.equal(maximum.hasMore, true)
  assert.equal(d1.bindCalls.at(-1).values.at(-1), 51)
  await assert.rejects(repository.listPendingPhotos({ limit: 51 }), GalleryAdminPendingPhotoRepositoryError)
})

test('keyset pagination uses photo id as a stable same-timestamp tie-breaker without duplicates or omissions', async (context) => {
  const { database, repository } = await fixture(); context.after(() => database.close())
  const tied = '2026-10-24T00:00:00.000Z'
  for (let index = 0; index < 7; index += 1) insertPhoto(database, index, 'pending', tied)
  const seen = []
  let cursor = null
  do {
    const page = await repository.listPendingPhotos({ cursor, limit: 2 })
    seen.push(...page.photos.map((photo) => photo.photoId))
    const last = page.photos.at(-1)
    cursor = page.hasMore ? { createdAt: last.createdAt, photoId: last.photoId } : null
  } while (cursor)
  assert.deepEqual(seen, ids.slice(0, 7))
  assert.equal(new Set(seen).size, 7)
})

test('cursor values cannot alter the fixed status predicate or become SQL fragments', async (context) => {
  const { database, d1, repository } = await fixture(); context.after(() => database.close())
  insertPhoto(database, 0, 'pending'); insertPhoto(database, 1, 'approved')
  const cursor = { createdAt: '2026-10-23T00:00:00.000Z', photoId: ids[0] }
  const page = await repository.listPendingPhotos({ cursor, limit: 10 })
  assert.deepEqual(page.photos.map((photo) => photo.photoId), [ids[0]])
  assert.equal(d1.lastSql.includes(cursor.photoId), false)
  await assert.rejects(repository.listPendingPhotos({
    cursor: { createdAt: "2026-10-23T00:00:00.000Z' OR 1=1 --", photoId: ids[0] }, limit: 10,
  }), GalleryAdminPendingPhotoRepositoryError)
})

test('empty results, malformed rows, and D1 failures fail safely', async (context) => {
  const { database, d1, repository } = await fixture(); context.after(() => database.close())
  assert.deepEqual(await repository.listPendingPhotos(), { photos: [], hasMore: false })
  const malformed = new GalleryAdminPendingPhotoRepository({ prepare: () => ({
    bind: () => ({ all: async () => ({ results: [{ id: ids[0] }] }) }),
  }) })
  await assert.rejects(malformed.listPendingPhotos(), (error) =>
    error instanceof GalleryAdminPendingPhotoRepositoryError && error.code === 'DATA_INTEGRITY')
  d1.failure = new Error('private SQL failure')
  await assert.rejects(repository.listPendingPhotos(), (error) =>
    error instanceof GalleryAdminPendingPhotoRepositoryError && error.code === 'DATABASE')
})
