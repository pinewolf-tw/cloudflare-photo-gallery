import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { GalleryAdminPreviewRepository } from '../gallery-preview/functions/_lib/galleryAdminPreviewRepository.ts'
import { createGalleryAdminPreviewProcessingSession } from '../gallery-preview/functions/_lib/galleryAdminPreviewProcessingSession.ts'

const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174003'
const SHA = 'a'.repeat(64)
const CREATED = '2026-10-25T01:00:00.000Z'
const CLAIMED = '2026-10-25T01:01:00.000Z'
const KEY = `admin-preview/${PHOTO_ID}/v2/${ATTEMPT_ID}/preview.webp`

function result() {
  return {
    kind: 'FOUND',
    source: {
      photoId: PHOTO_ID, photoStatus: 'pending',
      originalObjectKey: `originals/submission_123e4567-e89b-42d3-a456-426614174002/${PHOTO_ID}/object_123e4567-e89b-42d3-a456-426614174004`,
      originalSha256: SHA, originalMimeType: 'image/jpeg',
    },
    current: {
      revision: 1,
      preview: {
        photoId: PHOTO_ID, photoStatus: 'pending', status: 'PROCESSING', version: 2,
        attemptId: ATTEMPT_ID, objectKey: KEY, mimeType: null, byteLength: null,
        width: null, height: null, sourceSha256: null, claimedSourceSha256: SHA,
        errorCode: null, createdAt: CREATED, updatedAt: CLAIMED, completedAt: null,
      },
      history: {
        photoId: PHOTO_ID, version: 2, attemptId: ATTEMPT_ID, exactObjectKey: KEY,
        attemptStatus: 'PROCESSING', sourceSha256: null, claimedSourceSha256: SHA,
        putOutcome: 'UNKNOWN', createdAt: CLAIMED, updatedAt: CLAIMED, completedAt: null,
      },
    },
  }
}

test('creates immutable PROCESSING session with exact Claim identity and no authority grants', () => {
  const input = result()
  const session = createGalleryAdminPreviewProcessingSession(input)
  input.current.preview.attemptId = 'attempt_123e4567-e89b-42d3-a456-426614174099'
  assert.equal(session.claim.attemptId, ATTEMPT_ID)
  assert.equal(session.claim.claimedSourceSha256, SHA)
  assert(Object.isFrozen(session) && Object.isFrozen(session.source) && Object.isFrozen(session.claim))
  const serialized = JSON.stringify(session).toLowerCase()
  for (const forbidden of ['ready', 'retry', 'cleanup', 'fallback', 'putsuccess', 'publicurl']) {
    assert.equal(serialized.includes(forbidden), false)
  }
})

test('rejects every unreachable PROCESSING identity and metadata combination', () => {
  const mutations = [
    (v) => { v.source.photoStatus = 'approved' },
    (v) => { v.current.preview.status = 'FAILED' },
    (v) => { v.current.preview.version = 1 },
    (v) => { v.current.revision = 0 },
    (v) => { v.current.preview.attemptId = 'attempt_123e4567-e89b-42d3-a456-426614174099' },
    (v) => { v.current.preview.claimedSourceSha256 = 'b'.repeat(64) },
    (v) => { v.current.preview.objectKey = 'admin-preview/wrong' },
    (v) => { v.current.history = null },
    (v) => { v.current.history.putOutcome = 'STORED' },
    (v) => { v.current.preview.mimeType = 'image/webp' },
    (v) => { v.current.preview.errorCode = 'FAILED' },
    (v) => { v.current.history.completedAt = CLAIMED },
    (v) => { v.current.preview.updatedAt = 'invalid' },
  ]
  for (const mutate of mutations) {
    const value = result(); mutate(value)
    assert.throws(() => createGalleryAdminPreviewProcessingSession(value), TypeError)
  }
})

test('accessors, symbols, extra keys, prototypes, and reflection failures fail closed', () => {
  const values = []
  const accessor = result(); Object.defineProperty(accessor.current.preview, 'status', { enumerable: true, get: () => 'PROCESSING' }); values.push(accessor)
  const symbol = result(); symbol.current.history[Symbol('x')] = true; values.push(symbol)
  const extra = result(); extra.current.extra = true; values.push(extra)
  const prototype = result(); Object.setPrototypeOf(prototype.source, { unsafe: true }); values.push(prototype)
  values.push(new Proxy(result(), { ownKeys() { throw new Error('hostile') } }))
  for (const value of values) assert.throws(() => createGalleryAdminPreviewProcessingSession(value), TypeError)
})

test('descriptor snapshots prevent non-throwing Proxy TOCTOU at every nested level', () => {
  for (const path of ['root', 'source', 'current', 'preview', 'history']) {
    const value = result()
    const target = path === 'root' ? value : path === 'source' ? value.source
      : path === 'current' ? value.current : value.current[path]
    let reads = 0
    const proxy = new Proxy(target, { get(object, property, receiver) { reads++; return Reflect.get(object, property, receiver) } })
    if (path === 'root') {
      const session = createGalleryAdminPreviewProcessingSession(proxy)
      assert.equal(session.claim.attemptId, ATTEMPT_ID)
    } else if (path === 'source') value.source = proxy
    else if (path === 'current') value.current = proxy
    else value.current[path] = proxy
    if (path !== 'root') createGalleryAdminPreviewProcessingSession(value)
    assert.equal(reads, 0)
  }
})

test('real SQLite PROCESSING trigger state flows through B4B into Session validator', async (context) => {
  const db = new DatabaseSync(':memory:')
  context.after(() => db.close())
  db.exec(readFileSync(new URL('../migrations/gallery/0001_gallery.sql', import.meta.url), 'utf8'))
  db.exec(readFileSync(new URL('../migrations/gallery/0003_gallery_admin_preview_derivatives.sql', import.meta.url), 'utf8'))
  db.exec('BEGIN IMMEDIATE')
  db.exec(readFileSync(new URL('../migrations/gallery/0004_gallery_admin_preview_claimed_source.sql', import.meta.url), 'utf8'))
  db.exec('COMMIT')
  db.prepare(`INSERT INTO gallery_submissions (
    id, source, status, uploader_nickname, upload_token_hash, upload_token_expires_at,
    draft_expires_at, expected_photo_count, created_at
  ) VALUES (?, 'admin', 'completed', NULL, NULL, NULL, ?, 1, ?)`).run(
    'submission_123e4567-e89b-42d3-a456-426614174002', CLAIMED, CREATED,
  )
  db.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date, photographer_name,
    original_object_key, original_sha256, original_mime_type, original_bytes, created_at, updated_at
  ) VALUES (?, ?, 'pending', 0, 'upload-key', '2026-10-25', 'Photographer', ?, ?, 'image/jpeg', 100, ?, ?)`)
    .run(PHOTO_ID, 'submission_123e4567-e89b-42d3-a456-426614174002',
      `originals/submission_123e4567-e89b-42d3-a456-426614174002/${PHOTO_ID}/object_123e4567-e89b-42d3-a456-426614174004`, SHA, CREATED, CREATED)
  db.prepare(`INSERT INTO gallery_admin_preview_derivatives
    (photo_id, version, status, revision, created_at, updated_at, claimed_source_sha256)
    VALUES (?, 1, 'PENDING', 0, ?, ?, NULL)`).run(PHOTO_ID, CREATED, CREATED)
  db.prepare(`UPDATE gallery_admin_preview_derivatives
    SET status = 'PROCESSING', version = 2, attempt_id = ?, object_key = ?,
        claimed_source_sha256 = ?, revision = 1, updated_at = ?
    WHERE photo_id = ? AND status = 'PENDING' AND version = 1 AND revision = 0`)
    .run(ATTEMPT_ID, KEY, SHA, CLAIMED, PHOTO_ID)
  const repository = new GalleryAdminPreviewRepository(d1(db))
  const authoritative = await repository.getPendingPhotoForPreview(PHOTO_ID)
  const session = createGalleryAdminPreviewProcessingSession(authoritative)
  assert.equal(session.claim.attemptId, ATTEMPT_ID)
  assert.equal(session.source.originalSha256, SHA)
})

function d1(database) {
  return {
    prepare(sql) {
      let parameters = []
      return {
        bind(...values) { parameters = values; return this },
        async first() { return database.prepare(sql).get(...parameters) ?? null },
      }
    },
  }
}
