import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { GalleryD1Repository, GalleryD1RepositoryError } from '../functions/_lib/galleryD1Repository.ts'
import { InMemoryGalleryRepository } from './gallery-support/inMemoryGallery.ts'

const now = '2026-10-21T00:00:00.000Z'

class SQLiteD1Statement {
  constructor(owner, sql, values = []) { this.owner = owner; this.sql = sql; this.values = values }
  bind(...values) { this.owner.bindings.push({ sql: this.sql, values }); return new SQLiteD1Statement(this.owner, this.sql, values) }
  async first() { return this.owner.database.prepare(this.sql).get(...this.values) ?? null }
  async all() { return { results: this.owner.database.prepare(this.sql).all(...this.values), success: true, meta: { changes: 0 } } }
}

class SQLiteD1Database {
  constructor(database) {
    this.database = database
    this.failAtStatement = null
    this.firstMutationMetaOverride = null
    this.prepared = []
    this.bindings = []
  }
  prepare(sql) { this.prepared.push(sql); return new SQLiteD1Statement(this, sql) }
  async batch(statements) {
    this.database.exec('BEGIN IMMEDIATE')
    try {
      const results = []
      for (let index = 0; index < statements.length; index += 1) {
        if (this.failAtStatement === index) throw new Error('injected D1 batch failure')
        const statement = statements[index]
        if (/^\s*SELECT\b/i.test(statement.sql)) {
          results.push({ results: this.database.prepare(statement.sql).all(...statement.values), success: true, meta: { changes: 0 } })
        } else {
          const result = this.database.prepare(statement.sql).run(...statement.values)
          const meta = index === 0 && this.firstMutationMetaOverride !== null
            ? this.firstMutationMetaOverride
            : { changes: Number(result.changes) }
          results.push({ results: [], success: true, meta })
        }
      }
      this.database.exec('COMMIT')
      return results
    } catch (error) {
      this.database.exec('ROLLBACK')
      throw error
    } finally {
      this.failAtStatement = null
      this.firstMutationMetaOverride = null
    }
  }
}

function audit(id, action, submissionId, photoId = null, idempotencyKey = id) {
  return { id, action, actorType: 'admin', actorId: 'admin-a', submissionId, photoId,
    requestId: null, idempotencyKey, details: {}, createdAt: now }
}
function mutation(id, events = []) { return { id, auditEvents: events } }
function submission(id = 'submission-1') {
  return { id, source: 'fan', status: 'draft', uploaderNickname: null,
    uploadTokenExpiresAt: '2026-10-21T00:15:00.000Z', draftExpiresAt: '2026-10-22T00:00:00.000Z',
    photoCount: 0, totalBytes: 0, createdAt: now, finalizedAt: null, expectedPhotoCount: 1,
    uploadTokenHash: `hash-${id}`, uploadTokenConsumedAt: null, revision: 0, lastMutationId: null }
}
function photo(id = 'photo-1', submissionId = 'submission-1', key = 'upload-1', sortOrder = 0) {
  return { id, submissionId, source: 'fan', sortOrder, status: 'uploading',
    metadata: { takenDate: '2026-10-20', photographerName: '攝影者', stadium: '球場', description: null },
    pendingPhotographerName: null, originalObjectKey: `originals/${id}`, originalSha256: 'a'.repeat(64),
    originalMimeType: 'image/jpeg', originalBytes: 100, originalOrientation: 1,
    activeDisplayObjectKey: null, activeThumbnailObjectKey: null, activeVersion: 0,
    processingVersion: null, processingAttemptId: null, processingStartedAt: null,
    reviewerId: null, reviewedAt: null, publishedAt: null, rejectedAt: null, purgeAfter: null,
    hiddenAt: null, deletingAt: null, deletedAt: null, createdAt: now, updatedAt: now,
    width: 1200, height: 800, revision: 0, uploadIdempotencyKey: key,
    uploadRequestHash: 'b'.repeat(64),
    processingErrorCode: null, lastMutationId: null }
}

async function fixture() {
  const database = new DatabaseSync(':memory:')
  database.exec('PRAGMA foreign_keys = ON')
  database.exec(await readFile(new URL('../migrations/gallery/0001_gallery.sql', import.meta.url), 'utf8'))
  database.exec(await readFile(new URL('../migrations/gallery/0007_gallery_upload_request_hash.sql', import.meta.url), 'utf8'))
  const d1 = new SQLiteD1Database(database)
  return { database, d1, repository: new GalleryD1Repository(d1) }
}

test('D1 adapter creates, reads and atomically audits a submission', async (context) => {
  const { database, repository } = await fixture()
  context.after(() => database.close())
  const value = submission()
  await repository.createSubmission(value, mutation('mutation-create', [audit('audit-create', 'submission.created', value.id)]))
  const stored = await repository.getSubmission(value.id)
  assert.equal(stored.lastMutationId, 'mutation-create')
  assert.equal((await repository.listAudit())[0].action, 'submission.created')
})

test('photo insert increments once, persists ordering and rejects a duplicate upload key atomically', async (context) => {
  const { database, repository } = await fixture()
  context.after(() => database.close())
  const parent = submission()
  await repository.createSubmission(parent, mutation('create'))
  const first = photo()
  const inserted = await repository.insertPhotoAndIncrement(first, 0, 10, 100 * 1024 * 1024,
    mutation('insert-1', [audit('audit-upload-1', 'photo.uploaded', parent.id, first.id, 'upload-1')]))
  assert.equal(inserted.applied, true)
  assert.equal(inserted.value.photoCount, 1)
  assert.deepEqual((await repository.listPhotosBySubmission(parent.id)).map((item) => item.sortOrder), [0])
  assert.equal((await repository.findUploadedPhoto(parent.id, 'upload-1')).id, first.id)

  await assert.rejects(
    repository.insertPhotoAndIncrement(photo('photo-duplicate', parent.id, 'upload-1', 1), 1, 10, 100 * 1024 * 1024,
      mutation('insert-duplicate')),
    (error) => error instanceof GalleryD1RepositoryError && error.code === 'CONSTRAINT',
  )
  assert.equal((await repository.getSubmission(parent.id)).photoCount, 1)
})

test('public photo list is approved-only, bound, limited and deterministically ordered', async (context) => {
  const { database, d1, repository } = await fixture()
  context.after(() => database.close())
  const parent = submission()
  await repository.createSubmission(parent, mutation('create'))
  for (const [index, id] of ['photo-a', 'photo-b', 'photo-c', 'photo-d'].entries()) {
    await repository.insertPhotoAndIncrement(photo(id, parent.id, `upload-${id}`, index), index, 10, null, mutation(`insert-${id}`))
  }
  database.prepare(`UPDATE gallery_photos SET status = 'approved', active_version = 1,
    active_display_object_key = 'display-a', active_thumbnail_object_key = 'thumb-a',
    published_at = '2026-10-20T00:00:00.000Z' WHERE id = 'photo-a'`).run()
  database.prepare(`UPDATE gallery_photos SET status = 'approved', active_version = 1,
    active_display_object_key = 'display-b', active_thumbnail_object_key = 'thumb-b',
    published_at = '2026-10-21T00:00:00.000Z' WHERE id = 'photo-b'`).run()
  database.prepare(`UPDATE gallery_photos SET status = 'approved', active_version = 1,
    active_display_object_key = 'display-c', active_thumbnail_object_key = 'thumb-c',
    published_at = '2026-10-21T00:00:00.000Z' WHERE id = 'photo-c'`).run()
  database.prepare("UPDATE gallery_photos SET status = 'processing' WHERE id = 'photo-d'").run()

  const changesBeforeRead = database.prepare('SELECT total_changes() AS count').get().count
  d1.prepared.length = 0
  d1.bindings.length = 0
  const listed = await repository.listApprovedPublicPhotos(2)
  const changesAfterRead = database.prepare('SELECT total_changes() AS count').get().count

  assert.deepEqual(listed.map((item) => item.id), ['photo-c', 'photo-b'])
  assert.equal(listed.every((item) => item.status === 'approved'), true)
  assert.equal(changesAfterRead, changesBeforeRead)
  assert.equal(d1.prepared.length, 1)
  assert.match(d1.prepared[0], /WHERE p\.status = 'approved'/u)
  assert.match(d1.prepared[0], /ORDER BY p\.published_at DESC, p\.id DESC/u)
  assert.match(d1.prepared[0], /LIMIT \?/u)
  assert.deepEqual(d1.bindings, [{ sql: d1.prepared[0], values: [2] }])
})

test('public photo list validates its fixed limit before D1 access', async (context) => {
  const { database, d1, repository } = await fixture()
  context.after(() => database.close())
  for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 51]) {
    d1.prepared.length = 0
    await assert.rejects(repository.listApprovedPublicPhotos(limit), RangeError)
    assert.equal(d1.prepared.length, 0)
  }
  assert.deepEqual(await repository.listApprovedPublicPhotos(1), [])
})

test('public photo list propagates D1 read failures without fallback data', async () => {
  const repository = new GalleryD1Repository({
    prepare() { throw new Error('injected D1 read failure') },
  })
  await assert.rejects(repository.listApprovedPublicPhotos(1), /injected D1 read failure/u)
})

test('in-memory GalleryRepository implements the approved public list contract', async () => {
  const repository = new InMemoryGalleryRepository()
  repository.photos.set('photo-a', photo('photo-a'))
  repository.photos.set('photo-b', { ...photo('photo-b'), status: 'approved', publishedAt: '2026-10-21T00:00:00.000Z' })
  repository.photos.set('photo-c', { ...photo('photo-c'), status: 'approved', publishedAt: '2026-10-21T00:00:00.000Z' })
  assert.deepEqual((await repository.listApprovedPublicPhotos(1)).map((item) => item.id), ['photo-c'])
  await assert.rejects(repository.listApprovedPublicPhotos(51), RangeError)
})

test('revision CAS prevents a second admin mutation and suppresses its audit row', async (context) => {
  const { database, repository } = await fixture()
  context.after(() => database.close())
  const parent = submission()
  await repository.createSubmission(parent, mutation('create'))
  const item = photo()
  await repository.insertPhotoAndIncrement(item, 0, 10, null, mutation('insert'))
  await repository.finalizeSubmissionIfRevision(parent.id, 1, now, mutation('finalize'))
  const pending = await repository.getPhoto(item.id)

  const first = await repository.updatePhotoIfRevision(item.id, pending.revision, ['pending'],
    { status: 'rejected', rejectedAt: now, purgeAfter: '2026-11-20T00:00:00.000Z', updatedAt: now },
    mutation('review-a', [audit('audit-review-a', 'photo.rejected', parent.id, item.id, 'review-a')]))
  const second = await repository.updatePhotoIfRevision(item.id, pending.revision, ['pending'],
    { status: 'rejected', rejectedAt: now, purgeAfter: '2026-11-20T00:00:00.000Z', updatedAt: now },
    mutation('review-b', [audit('audit-review-b', 'photo.rejected', parent.id, item.id, 'review-b')]))
  assert.equal(first.applied, true)
  assert.equal(second.applied, false)
  assert.deepEqual((await repository.listAudit()).map((item) => item.id), ['audit-review-a'])
})

for (const [label, malformedMeta] of [
  ['missing changes', {}],
  ['string changes', { changes: '1' }],
  ['malformed changes', { changes: { value: 1 } }],
]) {
  test(`committed mutation with ${label} metadata remains ambiguous instead of becoming a CAS conflict`, async (context) => {
    const { database, d1, repository } = await fixture()
    context.after(() => database.close())
    const parent = submission()
    await repository.createSubmission(parent, mutation('create'))
    const item = photo()
    await repository.insertPhotoAndIncrement(item, 0, 10, null, mutation('insert'))
    await repository.finalizeSubmissionIfRevision(parent.id, 1, now, mutation('finalize'))
    const pending = await repository.getPhoto(item.id)

    d1.firstMutationMetaOverride = malformedMeta
    await assert.rejects(
      repository.updatePhotoIfRevision(pending.id, pending.revision, ['pending'], {
        status: 'approved', activeVersion: 1,
        activeDisplayObjectKey: 'derived/v1/display.webp',
        activeThumbnailObjectKey: 'derived/v1/thumbnail.webp',
        publishedAt: now, updatedAt: now,
      }, mutation(`approve-${label.replaceAll(' ', '-')}`)),
      (error) => error instanceof GalleryD1RepositoryError && error.code === 'DATABASE',
    )

    const committed = await repository.getPhoto(item.id)
    assert.equal(committed.status, 'approved')
    assert.equal(committed.activeDisplayObjectKey, 'derived/v1/display.webp')
    assert.equal(committed.activeThumbnailObjectKey, 'derived/v1/thumbnail.webp')
  })
}

test('audit constraint or injected batch failure rolls back its state mutation', async (context) => {
  const { database, d1, repository } = await fixture()
  context.after(() => database.close())
  const parent = submission()
  await repository.createSubmission(parent, mutation('create', [audit('audit-existing', 'submission.created', parent.id)]))

  await assert.rejects(
    repository.updateSubmissionIfRevision(parent.id, 0, { status: 'uploading' },
      mutation('bad-audit', [audit('audit-existing', 'submission.finalized', parent.id)])),
    (error) => error instanceof GalleryD1RepositoryError && error.code === 'CONSTRAINT',
  )
  assert.equal((await repository.getSubmission(parent.id)).status, 'draft')
  assert.equal((await repository.getSubmission(parent.id)).revision, 0)

  d1.failAtStatement = 1
  await assert.rejects(repository.updateSubmissionIfRevision(parent.id, 0, { status: 'uploading' }, mutation('injected')))
  assert.equal((await repository.getSubmission(parent.id)).status, 'draft')
})

test('finalize changes the submission and all photos in one guarded batch', async (context) => {
  const { database, repository } = await fixture()
  context.after(() => database.close())
  const parent = submission()
  await repository.createSubmission(parent, mutation('create'))
  await repository.insertPhotoAndIncrement(photo(), 0, 10, null, mutation('insert'))
  const finalized = await repository.finalizeSubmissionIfRevision(parent.id, 1, now,
    mutation('finalize', [audit('audit-finalize', 'submission.finalized', parent.id)]))
  assert.equal(finalized.applied, true)
  assert.equal(finalized.value.status, 'pending')
  assert.equal((await repository.getPhoto('photo-1')).status, 'pending')
})

test('failed derivative version switch preserves the previous active version', async (context) => {
  const { database, d1, repository } = await fixture()
  context.after(() => database.close())
  const parent = submission()
  await repository.createSubmission(parent, mutation('create'))
  await repository.insertPhotoAndIncrement(photo(), 0, 10, null, mutation('insert'))
  await repository.finalizeSubmissionIfRevision(parent.id, 1, now, mutation('finalize'))
  let current = await repository.getPhoto('photo-1')
  await repository.updatePhotoIfRevision(current.id, current.revision, ['pending'], {
    status: 'approved', activeVersion: 1, activeDisplayObjectKey: 'derived/v1/display.webp',
    activeThumbnailObjectKey: 'derived/v1/thumbnail.webp', publishedAt: now, updatedAt: now,
  }, mutation('publish-v1'))
  current = await repository.getPhoto(current.id)
  await repository.updatePhotoIfRevision(current.id, current.revision, ['approved'], {
    status: 'processing', processingVersion: 2, processingAttemptId: 'attempt-v2',
    processingStartedAt: now, updatedAt: now,
  }, mutation('start-v2'))
  current = await repository.getPhoto(current.id)

  d1.failAtStatement = 1
  await assert.rejects(repository.updatePhotoIfRevision(current.id, current.revision, ['processing'], {
    status: 'approved', activeVersion: 2, activeDisplayObjectKey: 'derived/v2/display.webp',
    activeThumbnailObjectKey: 'derived/v2/thumbnail.webp', processingVersion: null,
    processingAttemptId: null, processingStartedAt: null, publishedAt: now, updatedAt: now,
  }, mutation('finish-v2', [audit('audit-v2', 'photo.processing_succeeded', parent.id, current.id)])))
  const preserved = await repository.getPhoto(current.id)
  assert.equal(preserved.status, 'processing')
  assert.equal(preserved.activeVersion, 1)
  assert.equal(preserved.activeDisplayObjectKey, 'derived/v1/display.webp')
})

test('admin idempotency lookup is scoped to the acting admin', async (context) => {
  const { database, repository } = await fixture()
  context.after(() => database.close())
  const parent = submission()
  await repository.createSubmission(parent, mutation('create', [audit('audit-scope', 'submission.created', parent.id, null, 'same-key')]))
  assert.equal(await repository.findAuditByIdempotency('submission.created', 'same-key', 'admin-b'), null)
  assert.equal((await repository.findAuditByIdempotency('submission.created', 'same-key', 'admin-a')).id, 'audit-scope')
})
