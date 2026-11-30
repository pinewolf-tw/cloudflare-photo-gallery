import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { createGalleryPublicPhotoMediaHandler } from '../gallery-preview/functions/_lib/galleryPublicPhotoMediaHandler.ts'
import { onRequest } from '../gallery-preview/functions/gallery-media/[photoId]/[version]/[variant].ts'

const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174002'
const DISPLAY_KEY = `derived/${PHOTO_ID}/v1/${ATTEMPT_ID}/display.webp`
const THUMBNAIL_KEY = `derived/${PHOTO_ID}/v1/${ATTEMPT_ID}/thumbnail.webp`

function webpBytes() {
  return Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]).buffer
}

function request(path = `/gallery-media/${PHOTO_ID}/1/display`, options = {}) {
  return new Request(`https://gallery-preview.example.test${path}`, options)
}

function approvedRow() {
  return {
    id: PHOTO_ID, submission_id: 'submission_123e4567-e89b-42d3-a456-426614174000', source: 'fan',
    status: 'approved', sort_order: 0, upload_idempotency_key: 'upload-key', taken_date: '2026-10-20',
    photographer_name: 'Photographer', pending_photographer_name: null, stadium: null, description: null,
    original_object_key: 'originals/private', original_sha256: 'a'.repeat(64), original_mime_type: 'image/jpeg',
    original_bytes: 100, original_width: 1200, original_height: 800, original_orientation: 1,
    active_display_object_key: DISPLAY_KEY, active_thumbnail_object_key: THUMBNAIL_KEY, active_version: 1,
    processing_version: null, processing_attempt_id: null, processing_started_at: null, processing_error_code: null,
    revision: 2, last_mutation_id: 'private-mutation', reviewer_id: 'admin@example.test',
    reviewed_at: '2026-10-25T00:00:00.000Z', published_at: '2026-10-25T00:00:00.000Z',
    rejected_at: null, purge_after: null, hidden_at: null, deleting_at: null, deleted_at: null,
    created_at: '2026-10-24T00:00:00.000Z', updated_at: '2026-10-25T00:00:00.000Z',
  }
}

function environment() {
  const calls = { prepare: 0, first: 0, batch: 0, get: [], put: 0, delete: 0, head: 0, worker: 0 }
  const database = {
    prepare() {
      calls.prepare += 1
      return {
        bind() {
          return { async first() { calls.first += 1; return approvedRow() } }
        },
      }
    },
    async batch() { calls.batch += 1; throw new Error('D1 mutation forbidden') },
  }
  const bucket = {
    async get(key) {
      calls.get.push(key)
      if (key !== DISPLAY_KEY && key !== THUMBNAIL_KEY) return null
      const bytes = webpBytes()
      return { async arrayBuffer() { return bytes.slice(0) } }
    },
    put() { calls.put += 1; throw new Error('R2 PUT forbidden') },
    delete() { calls.delete += 1; throw new Error('R2 DELETE forbidden') },
    head() { calls.head += 1; throw new Error('R2 HEAD forbidden') },
  }
  const worker = { fetch() { calls.worker += 1; throw new Error('Worker forbidden') } }
  return {
    env: {
      GALLERY_ENVIRONMENT: 'preview-test', GALLERY_DB: database,
      GALLERY_BUCKET: bucket, GALLERY_IMAGE_PROCESSOR: worker,
    },
    calls,
  }
}

test('approved display and thumbnail return exact WebP bytes with private no-store headers', async () => {
  for (const variant of ['display', 'thumbnail']) {
    const expected = webpBytes()
    let calls = 0
    const handler = createGalleryPublicPhotoMediaHandler({ createService: () => ({
      async getSimpleV1PublicPhotoMedia(photoId, version, receivedVariant) {
        calls += 1
        assert.equal(photoId, PHOTO_ID)
        assert.equal(version, 1)
        assert.equal(receivedVariant, variant)
        return expected.slice(0)
      },
    }) })
    const response = await handler(request(`/gallery-media/${PHOTO_ID}/1/${variant}`))
    assert.equal(response.status, 200)
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array(expected))
    assert.equal(response.headers.get('content-type'), 'image/webp')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(response.headers.get('content-disposition'), 'inline')
    assert.equal(response.headers.has('etag'), false)
    assert.equal(response.headers.has('last-modified'), false)
    assert.equal(calls, 1)
  }
})

test('null is a fixed safe 404 and exceptions are a fixed safe 503', async () => {
  const missing = createGalleryPublicPhotoMediaHandler({ createService: () => ({
    async getSimpleV1PublicPhotoMedia() { return null },
  }) })
  const notFound = await missing(request())
  assert.equal(notFound.status, 404)
  assert.equal(notFound.headers.get('cache-control'), 'no-store')
  assert.equal(notFound.headers.get('x-content-type-options'), 'nosniff')

  const failing = createGalleryPublicPhotoMediaHandler({ createService: () => ({
    async getSimpleV1PublicPhotoMedia() { throw new Error(`private R2 key ${DISPLAY_KEY}`) },
  }) })
  const unavailable = await failing(request())
  assert.equal(unavailable.status, 503)
  const encoded = await unavailable.text()
  assert.equal(encoded.includes(DISPLAY_KEY), false)
  assert.equal(encoded.includes('private R2'), false)
})

test('method, path, identity, version, variant, query, and Range fail before Service creation', async () => {
  const cases = [
    [request(undefined, { method: 'POST' }), 405],
    [request(`/gallery-media/photo_invalid/1/display`), 400],
    [request(`/gallery-media/${PHOTO_ID}/0/display`), 400],
    [request(`/gallery-media/${PHOTO_ID}/01/display`), 400],
    [request(`/gallery-media/${PHOTO_ID}/9007199254740992/display`), 400],
    [request(`/gallery-media/${PHOTO_ID}/1/original`), 400],
    [request(`/gallery-media/${PHOTO_ID}/1/display/`), 400],
    [request(`/gallery-media/${PHOTO_ID}/1/display/extra`), 400],
    [request(`/gallery-media/${PHOTO_ID}/1/display?download=1`), 400],
    [request(`/gallery-media/${PHOTO_ID}/1/display`, { headers: { range: 'bytes=0-3' } }), 400],
  ]
  let factoryCalls = 0
  const handler = createGalleryPublicPhotoMediaHandler({ createService() {
    factoryCalls += 1
    throw new Error('must not create')
  } })
  for (const [input, status] of cases) {
    const response = await handler(input)
    assert.equal(response.status, status)
    assert.notEqual(response.status, 206)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  }
  assert.equal(factoryCalls, 0)
})

test('malformed Service output fails closed without exposing or partially serving it', async () => {
  const handler = createGalleryPublicPhotoMediaHandler({ createService: () => ({
    async getSimpleV1PublicPhotoMedia() { return new Uint8Array(webpBytes()) },
  }) })
  const response = await handler(request())
  assert.equal(response.status, 503)
  assert.notEqual(response.status, 206)
})

test('Pages route uses Preview Service once and performs only two D1 reads and one exact R2 GET', async () => {
  const fixture = environment()
  const response = await onRequest({ request: request(), env: fixture.env })
  assert.equal(response.status, 200)
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array(webpBytes()))
  assert.equal(fixture.calls.prepare, 2)
  assert.equal(fixture.calls.first, 2)
  assert.deepEqual(fixture.calls.get, [DISPLAY_KEY])
  assert.equal(fixture.calls.batch, 0)
  assert.equal(fixture.calls.put, 0)
  assert.equal(fixture.calls.delete, 0)
  assert.equal(fixture.calls.head, 0)
  assert.equal(fixture.calls.worker, 0)
})

test('route, Handler, and Preview allowlists remain exact and contain no legacy or Production path', async () => {
  const routeSource = await readFile(new URL('../gallery-preview/functions/gallery-media/[photoId]/[version]/[variant].ts', import.meta.url), 'utf8')
  const handlerSource = await readFile(new URL('../gallery-preview/functions/_lib/galleryPublicPhotoMediaHandler.ts', import.meta.url), 'utf8')
  const routes = JSON.parse(await readFile(new URL('../public/_routes.json', import.meta.url), 'utf8'))
  assert.deepEqual(routes.include, [
    '/api/gallery/photos', '/api/gallery/submissions',
    '/api/gallery/submissions/*/photos', '/api/gallery/submissions/*/finalize', '/gallery-media/*/*/*',
    '/api/admin/gallery/photos', '/api/admin/gallery/lifecycle', '/api/admin/gallery/photos/approved',
    '/api/admin/gallery/photos/processing-failed', '/api/admin/gallery/photos/*/approve',
    '/api/admin/gallery/photos/*/reject', '/api/admin/gallery/photos/*/hide',
    '/api/admin/gallery/photos/*/preview',
    '/api/admin/gallery/photos/*/preview/generate',
  ])
  assert.match(routeSource, /createGalleryPreviewService\(env\)/u)
  assert.match(handlerSource, /getSimpleV1PublicPhotoMedia/u)
  for (const forbidden of ['getPublicPhoto(', 'isGalleryPhotoPublic', 'SELECT ', '.put(', '.delete(', 'CF_ACCESS_', 'Production']) {
    assert.equal(`${routeSource}\n${handlerSource}`.includes(forbidden), false, forbidden)
  }
})
