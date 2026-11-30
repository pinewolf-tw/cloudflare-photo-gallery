import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import {
  GalleryAdminApprovedPhotoRepository,
  GalleryAdminApprovedPhotoRepositoryError,
} from '../gallery-preview/functions/_lib/galleryAdminApprovedPhotoRepository.ts'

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
    SUBMISSION_ID, '2026-10-25T00:00:00.000Z', '2026-10-24T00:00:00.000Z')
  const d1 = new SQLiteD1Database(database)
  return { database, d1, repository: new GalleryAdminApprovedPhotoRepository(d1) }
}

function insertPhoto(database, index, status = 'approved', publishedAt = `2026-10-24T00:00:${String(index).padStart(2, '0')}.000Z`) {
  database.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, stadium, description, original_object_key, original_sha256,
    original_mime_type, original_bytes, active_display_object_key,
    active_thumbnail_object_key, active_version, published_at, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, '2026-10-20', '攝影者', NULL, NULL, ?, ?, 'image/jpeg', 100, ?, ?, ?, ?, ?, ?)`)
    .run(ids[index], SUBMISSION_ID, status, index, `upload-${index}`, `original/${index}`, 'a'.repeat(64),
      status === 'approved' ? `derived/${ids[index]}/v1/attempt_00000000-0000-4000-8000-000000000001/display.webp` : null,
      status === 'approved' ? `derived/${ids[index]}/v1/attempt_00000000-0000-4000-8000-000000000001/thumbnail.webp` : null,
      status === 'approved' ? 1 : 0, status === 'approved' ? publishedAt : null,
      '2026-10-20T00:00:00.000Z', '2026-10-20T00:00:00.000Z')
}

test('approved reader uses fixed filter, descending order, safe projection, and bind parameters', async (context) => {
  const { database, d1, repository } = await fixture(); context.after(() => database.close())
  insertPhoto(database, 0, 'pending'); insertPhoto(database, 1, 'hidden'); insertPhoto(database, 2)
  const page = await repository.listApprovedPhotos()
  assert.deepEqual(page, { photos: [{ photoId: ids[2], status: 'approved', takenDate: '2026-10-20',
    photographerName: '攝影者', stadium: null, description: null,
    publishedAt: '2026-10-24T00:00:02.000Z', activeVersion: 1 }], hasMore: false })
  assert.match(d1.lastSql, /WHERE status = 'approved'/u)
  assert.match(d1.lastSql, /ORDER BY published_at DESC, id DESC/u)
  assert.doesNotMatch(d1.lastSql, /SELECT\s+\*/iu)
  assert.deepEqual(d1.bindCalls.at(-1).values, [null, null, null, null, 21])
})

test('default, maximum, and limit-plus-one pagination are enforced', async (context) => {
  const { database, d1, repository } = await fixture(); context.after(() => database.close())
  for (let index = 0; index < 55; index += 1) insertPhoto(database, index)
  assert.deepEqual((await repository.listApprovedPhotos()).photos.length, 20)
  assert.equal(d1.bindCalls.at(-1).values.at(-1), 21)
  const maximum = await repository.listApprovedPhotos({ limit: 50 })
  assert.equal(maximum.photos.length, 50); assert.equal(maximum.hasMore, true)
  await assert.rejects(repository.listApprovedPhotos({ limit: 51 }), GalleryAdminApprovedPhotoRepositoryError)
})

test('descending keyset pagination is stable for an unchanged result set', async (context) => {
  const { database, repository } = await fixture(); context.after(() => database.close())
  const tied = '2026-10-24T00:00:00.000Z'
  for (let index = 0; index < 7; index += 1) insertPhoto(database, index, 'approved', tied)
  const seen = []
  let cursor = null
  do {
    const page = await repository.listApprovedPhotos({ cursor, limit: 2 })
    seen.push(...page.photos.map((photo) => photo.photoId))
    const last = page.photos.at(-1)
    cursor = page.hasMore ? { publishedAt: last.publishedAt, photoId: last.photoId } : null
  } while (cursor)
  assert.deepEqual(seen, ids.slice(0, 7).reverse())
  assert.equal(new Set(seen).size, 7)
})

test('cursor is parameterized and malformed rows or D1 failures fail closed', async (context) => {
  const { database, d1, repository } = await fixture(); context.after(() => database.close())
  insertPhoto(database, 0)
  const cursor = { publishedAt: '2026-10-25T00:00:00.000Z', photoId: ids[0] }
  await repository.listApprovedPhotos({ cursor, limit: 10 })
  assert.equal(d1.lastSql.includes(cursor.photoId), false)
  await assert.rejects(repository.listApprovedPhotos({
    cursor: { publishedAt: "2026-10-25T00:00:00.000Z' OR 1=1 --", photoId: ids[0] }, limit: 10,
  }), GalleryAdminApprovedPhotoRepositoryError)
  const malformed = new GalleryAdminApprovedPhotoRepository({ prepare: () => ({
    bind: () => ({ all: async () => ({ results: [{ id: ids[0] }] }) }),
  }) })
  await assert.rejects(malformed.listApprovedPhotos(), GalleryAdminApprovedPhotoRepositoryError)
  d1.failure = new Error('private SQL failure')
  await assert.rejects(repository.listApprovedPhotos(), (error) =>
    error instanceof GalleryAdminApprovedPhotoRepositoryError && error.code === 'DATABASE')
})
