import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import { createGalleryPublicPhotosHandler } from '../gallery-preview/functions/_lib/galleryPublicPhotosHandler.ts'
import { onRequest } from '../gallery-preview/functions/api/gallery/photos.ts'

const PHOTO_ID = 'photo_00000000-0000-4000-8000-000000000001'
const SUBMISSION_ID = 'submission_00000000-0000-4000-8000-000000000001'

function row(overrides = {}) {
  return {
    id: PHOTO_ID, submission_id: SUBMISSION_ID, source: 'fan', status: 'approved', sort_order: 0,
    upload_idempotency_key: 'upload-key', taken_date: '2026-10-20', photographer_name: 'Photographer',
    pending_photographer_name: null, stadium: null, description: 'Approved photo',
    original_object_key: 'private/original', original_sha256: 'a'.repeat(64), original_mime_type: 'image/jpeg',
    original_bytes: 100, original_width: 1200, original_height: 800, original_orientation: 1,
    active_display_object_key: 'private/display', active_thumbnail_object_key: ['private', 'thumbnail'].join('/'), active_version: 1,
    processing_version: null, processing_attempt_id: null, processing_started_at: null, processing_error_code: null,
    revision: 2, last_mutation_id: 'private-mutation', reviewer_id: 'admin@example.test',
    reviewed_at: '2026-10-25T00:00:00.000Z', published_at: '2026-10-25T00:00:00.000Z',
    rejected_at: null, purge_after: null, hidden_at: null, deleting_at: null, deleted_at: null,
    created_at: '2026-10-24T00:00:00.000Z', updated_at: '2026-10-25T00:00:00.000Z',
    ...overrides,
  }
}

function environment(results = [row()], readError = null) {
  const calls = { prepare: 0, bind: 0, all: 0, mutations: 0, r2: 0, worker: 0, values: null, sql: null }
  const database = {
    prepare(sql) {
      calls.prepare += 1
      calls.sql = sql
      return {
        bind(...values) {
          calls.bind += 1
          calls.values = values
          return { async all() { calls.all += 1; if (readError) throw readError; return { results } } }
        },
      }
    },
    async batch() { calls.mutations += 1; throw new Error('D1 mutation forbidden') },
  }
  const bucket = {
    put() { calls.r2 += 1; throw new Error('R2 forbidden') },
    get() { calls.r2 += 1; throw new Error('R2 forbidden') },
    delete() { calls.r2 += 1; throw new Error('R2 forbidden') },
    head() { calls.r2 += 1; throw new Error('R2 forbidden') },
  }
  const worker = { fetch() { calls.worker += 1; throw new Error('Worker forbidden') } }
  return { env: { GALLERY_ENVIRONMENT: 'preview-test', GALLERY_DB: database, GALLERY_BUCKET: bucket, GALLERY_IMAGE_PROCESSOR: worker }, calls }
}

function request(path = '/api/gallery/photos', method = 'GET') {
  return new Request(`https://gallery-preview.example.test${path}`, { method })
}

test('paged browse counts the full eligible album and walks stable photo, album and location cursors', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE gallery_photos (
    id TEXT, taken_date TEXT, photographer_name TEXT, stadium TEXT, description TEXT,
    published_at TEXT, active_version INTEGER, status TEXT,
    active_display_object_key TEXT, active_thumbnail_object_key TEXT
  )`)
  const insert = db.prepare('INSERT INTO gallery_photos VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const id = (n) => `photo_00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const add = (n, stadium, { date = '2026-11-01', status = 'approved', key = 'private/display',
    published = '2026-11-02T00:00:00.000Z' } = {}) => {
    insert.run(id(n), date, 'Photographer', stadium, null, published, 1, status, key, ['private', 'thumb'].join('/'))
  }
  for (let i = 1; i <= 63; i++) add(i, i % 2 ? 'studio' : 'Main studio')
  add(70, null)
  add(71, 'City Park', { date: '2026-10-31' })
  add(72, 'city park', { date: '2026-10-31' })
  add(90, 'studio', { status: 'pending' })
  add(91, 'studio', { status: 'hidden' })
  add(92, 'studio', { key: 'private/display ' })
  add(93, 'studio', { published: '2026-11-02' })
  add(94, 'studio', { status: 'rejected' })
  add(95, 'studio')
  db.prepare('UPDATE gallery_photos SET id = ? WHERE id = ?').run(id(95).replace('-8000-', '-7000-'), id(95))
  const fixture = environment()
  fixture.env.GALLERY_DB.prepare = (sql) => ({
    bind: (...values) => ({ all: async () => ({ results: db.prepare(sql).all(...values) }) }),
  })
  async function get(params) {
    const response = await onRequest({ request: request('/api/gallery/photos?' + new URLSearchParams(params)), env: fixture.env })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const payload = await response.json()
    assert.doesNotMatch(JSON.stringify(payload), /private\//u)
    return payload
  }
  async function all(view, params = {}) {
    const rows = []
    let cursor = null
    for (let page = 0; page < 10; page++) {
      const data = await get({ view, ...params, ...(cursor === null ? {} : { cursor }) })
      rows.push(...data[view])
      if (data.nextCursor === null) return rows
      assert.notEqual(data.nextCursor, cursor)
      cursor = data.nextCursor
    }
    assert.fail('pagination did not terminate')
  }
  const albums = await all('albums', { limit: '1' })
  assert.deepEqual(albums.map(({ takenDate, stadium, count, coverPhotoId }) => [takenDate, stadium, count, coverPhotoId]), [
    ['2026-11-01', null, 1, id(70)],
    ['2026-11-01', 'studio', 63, id(63)],
    ['2026-10-31', 'city park', 2, id(72)],
  ])
  const photos = await all('photos', { limit: '50', takenDate: '2026-11-01', stadium: 'studio' })
  assert.deepEqual(photos.map((photo) => photo.photoId), Array.from({ length: 63 }, (_, i) => id(63 - i)))
  assert.equal((await all('photos', { limit: '50' })).length, 66)
  assert.deepEqual((await all('photos', { stadium: '' })).map((photo) => photo.photoId), [id(70)])
  assert.deepEqual((await all('locations', { limit: '1' })).map((item) => item.stadium), [null, 'city park', 'studio'])
  const first = await get({ view: 'photos', limit: '1', stadium: '' })
  assert.equal(first.nextCursor, null)
  const unfiltered = await get({ view: 'photos', limit: '1' })
  const badParams = new URLSearchParams({ view: 'photos', stadium: '', cursor: unfiltered.nextCursor })
  const bad = await onRequest({ request: request('/api/gallery/photos?' + badParams), env: fixture.env })
  assert.equal(bad.status, 400)
  assert.equal(fixture.calls.mutations, 0)
  assert.equal(fixture.calls.r2, 0)
})

test('public GET returns only Service-projected metadata with the default limit', async () => {
  const fixture = environment()
  const response = await onRequest({ request: request(), env: fixture.env })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(await response.json(), { photos: [{
    photoId: PHOTO_ID, takenDate: '2026-10-20', photographerName: 'Photographer', stadium: null,
    description: 'Approved photo', publishedAt: '2026-10-25T00:00:00.000Z', activeVersion: 1,
  }] })
  assert.deepEqual(fixture.calls.values, [20])
  assert.match(fixture.calls.sql, /WHERE p\.status = 'approved'/u)
  assert.equal(fixture.calls.mutations, 0)
  assert.equal(fixture.calls.r2, 0)
  assert.equal(fixture.calls.worker, 0)
})

test('empty public list is returned without Mock fallback', async () => {
  const fixture = environment([])
  const response = await onRequest({ request: request(), env: fixture.env })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { photos: [] })
})

test('canonical limits 1 and 50 are delegated exactly once', async () => {
  for (const limit of [1, 50]) {
    const fixture = environment([])
    const response = await onRequest({ request: request(`/api/gallery/photos?limit=${limit}`), env: fixture.env })
    assert.equal(response.status, 200)
    assert.deepEqual(fixture.calls.values, [limit])
    assert.equal(fixture.calls.all, 1)
  }
})

test('invalid, duplicate, and unknown query parameters fail before Service creation', async () => {
  for (const query of ['limit=0', 'limit=51', 'limit=-1', 'limit=1.5', 'limit=NaN', 'limit=01', 'limit=1&limit=2', 'status=approved', 'cursor=x']) {
    let factoryCalls = 0
    const handler = createGalleryPublicPhotosHandler({ createService() { factoryCalls += 1; throw new Error('must not run') } })
    const response = await handler(request(`/api/gallery/photos?${query}`))
    assert.equal(response.status, 400)
    assert.equal(factoryCalls, 0)
  }
})

test('method and exact path validation occur before Service creation', async () => {
  for (const [path, method, status] of [
    ['/api/gallery/photos', 'POST', 405], ['/api/gallery/photos/', 'GET', 400],
    ['/api/gallery/photos/extra', 'GET', 400], ['/api/gallery/photo', 'GET', 400],
  ]) {
    let factoryCalls = 0
    const handler = createGalleryPublicPhotosHandler({ createService() { factoryCalls += 1; throw new Error('must not run') } })
    assert.equal((await handler(request(path, method))).status, status)
    assert.equal(factoryCalls, 0)
  }
})

test('Service failure is a fixed safe 503 without retry or fallback', async () => {
  let calls = 0
  const handler = createGalleryPublicPhotosHandler({ createService: () => ({
    async listSimpleV1PublicPhotos() { calls += 1; throw new Error('private D1 SQL detail') },
  }) })
  const response = await handler(request())
  assert.equal(response.status, 503)
  const encoded = await response.text()
  assert.match(encoded, /INTERNAL_ERROR/u)
  assert.equal(encoded.includes('private D1 SQL detail'), false)
  assert.equal(calls, 1)
})

test('Handler projects the exact public schema and drops unexpected sensitive fields', async () => {
  const handler = createGalleryPublicPhotosHandler({ createService: () => ({
    async listSimpleV1PublicPhotos() {
      return [{
        photoId: PHOTO_ID, takenDate: '2026-10-20', photographerName: 'Photographer', stadium: null,
        description: null, publishedAt: '2026-10-25T00:00:00.000Z', activeVersion: 1,
        originalObjectKey: 'secret', reviewerId: 'secret', displayUrl: 'secret', uploadToken: 'secret',
      }]
    },
  }) })
  const encoded = await (await handler(request())).text()
  for (const forbidden of ['originalObjectKey', 'reviewerId', 'displayUrl', 'uploadToken', 'secret']) {
    assert.equal(encoded.includes(forbidden), false)
  }
})

test('route and Preview allowlists are exact and contain no Production dependency', async () => {
  const routeSource = await readFile(new URL('../gallery-preview/functions/api/gallery/photos.ts', import.meta.url), 'utf8')
  const handlerSource = await readFile(new URL('../gallery-preview/functions/_lib/galleryPublicPhotosHandler.ts', import.meta.url), 'utf8')
  const routes = JSON.parse(await readFile(new URL('../public/_routes.json', import.meta.url), 'utf8'))
  assert.deepEqual(routes.include, [
    '/api/gallery/photos', '/api/gallery/submissions',
    '/api/gallery/submissions/*/photos', '/api/gallery/submissions/*/finalize',
    '/gallery-media/*/*/*', '/api/admin/gallery/photos', '/api/admin/gallery/lifecycle', '/api/admin/gallery/photos/approved',
    '/api/admin/gallery/photos/processing-failed',
    '/api/admin/gallery/photos/*/approve', '/api/admin/gallery/photos/*/reject', '/api/admin/gallery/photos/*/hide',
    '/api/admin/gallery/photos/*/preview',
    '/api/admin/gallery/photos/*/preview/generate',
  ])
  assert.match(routeSource, /createGalleryPreviewService\(env\)/u)
  assert.match(handlerSource, /listSimpleV1PublicPhotos/u)
  for (const forbidden of ['getPublicPhoto(', 'isGalleryPhotoPublic', 'SELECT ', '.put(', '.delete(', 'CF_ACCESS_', 'Production']) {
    assert.equal(`${routeSource}\n${handlerSource}`.includes(forbidden), false, forbidden)
  }
})
