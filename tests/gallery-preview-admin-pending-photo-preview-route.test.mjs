import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

import { createGalleryAdminPendingPhotoPreviewHandler } from '../gallery-preview/functions/_lib/galleryAdminPendingPhotoPreviewHandler.ts'
import { onRequest } from '../gallery-preview/functions/api/admin/gallery/photos/[photoId]/preview.ts'

const ISSUER = 'https://pending-preview-route-test.cloudflareaccess.com'
const AUDIENCE = 'pending-preview-route-audience'
const EMAIL = 'admin@example.test'
const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174002'
const OBJECT_KEY = `admin-preview/${PHOTO_ID}/v2/${ATTEMPT_ID}/preview.webp`
const CREATED_AT = '2026-10-24T00:00:00.000Z'
const COMPLETED_AT = '2026-10-24T00:02:00.000Z'
const SHA256 = 'c'.repeat(64)
const { publicKey, privateKey } = await generateKeyPair('RS256')
const { privateKey: invalidPrivateKey } = await generateKeyPair('RS256')
const jwk = await exportJWK(publicKey)
jwk.kid = 'pending-preview-route-key'
jwk.alg = 'RS256'

const originalFetch = globalThis.fetch
globalThis.fetch = async (input, init) => String(input) === `${ISSUER}/cdn-cgi/access/certs`
  ? Response.json({ keys: [jwk] })
  : originalFetch(input, init)
test.after(() => { globalThis.fetch = originalFetch })

function webpBytes() {
  return Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]).buffer
}

function readyPreview(overrides = {}) {
  return Object.freeze({
    photoId: PHOTO_ID, photoStatus: 'pending', status: 'READY', version: 2,
    attemptId: ATTEMPT_ID, objectKey: OBJECT_KEY, mimeType: 'image/webp', byteLength: 12,
    width: 480, height: 320, sourceSha256: SHA256, claimedSourceSha256: SHA256,
    errorCode: null, createdAt: CREATED_AT, updatedAt: COMPLETED_AT,
    completedAt: COMPLETED_AT, ...overrides,
  })
}

function found(overrides = {}) {
  return { kind: 'FOUND', revision: 2, preview: readyPreview(), ...overrides }
}

function environment(overrides = {}) {
  return {
    GALLERY_ACCESS_TEAM_DOMAIN: ISSUER,
    GALLERY_ACCESS_AUD: AUDIENCE,
    GALLERY_ACCESS_ADMIN_EMAILS: EMAIL,
    ...overrides,
  }
}

async function token(overrides = {}) {
  return new SignJWT({ email: overrides.email ?? EMAIL, type: 'app' })
    .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
    .setIssuer(ISSUER)
    .setAudience(overrides.audience ?? AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(overrides.expiration ?? '5m')
    .sign(overrides.privateKey ?? privateKey)
}

async function request(options = {}) {
  const headers = new Headers(options.headers)
  if (options.jwt !== null) headers.set('Cf-Access-Jwt-Assertion', options.jwt ?? await token())
  return new Request(`https://gallery-preview.example.test${options.path ?? `/api/admin/gallery/photos/${PHOTO_ID}/preview`}`, {
    method: options.method ?? 'GET', headers,
  })
}

function handlerFixture({ reads = [found(), found()], bytes = webpBytes(), readError = null } = {}) {
  const calls = { repositoryFactory: 0, storageFactory: 0, reads: 0, gets: [], puts: 0, deletes: 0, worker: 0 }
  const handler = createGalleryAdminPendingPhotoPreviewHandler({
    environment: environment(),
    createRepository() {
      calls.repositoryFactory += 1
      return { async getReadyPreviewForAdmin() {
        calls.reads += 1
        if (readError) throw readError
        return reads[calls.reads - 1] ?? reads.at(-1)
      }, async getPendingPhotoForPreview() { throw new Error('forbidden') }, async getCurrentPreviewState() { throw new Error('forbidden') } }
    },
    createStorage() {
      calls.storageFactory += 1
      return { async get(key) { calls.gets.push(key); return bytes }, put() { calls.puts += 1 }, delete() { calls.deletes += 1 } }
    },
  })
  return { calls, handler }
}

test('valid Access reads READY pending preview twice and returns exact private WebP response', async () => {
  const fixture = handlerFixture()
  const response = await fixture.handler(await request())
  assert.equal(response.status, 200)
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array(webpBytes()))
  assert.equal(response.headers.get('content-type'), 'image/webp')
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(response.headers.get('content-disposition'), 'inline')
  assert.equal(response.headers.get('content-security-policy'), 'sandbox')
  assert.equal(response.headers.has('etag'), false)
  assert.equal(response.headers.has('last-modified'), false)
  assert.equal(fixture.calls.reads, 2)
  assert.deepEqual(fixture.calls.gets, [OBJECT_KEY])
  assert.equal(fixture.calls.puts, 0)
  assert.equal(fixture.calls.deletes, 0)
})

test('missing, invalid, expired, wrong-audience, and non-allowlisted Access perform zero factories and reads', async () => {
  const cases = [
    [null, 401], [await token({ privateKey: invalidPrivateKey }), 401],
    [await token({ expiration: Math.floor(Date.now() / 1000) - 60 }), 401],
    [await token({ audience: 'wrong-audience' }), 401],
    [await token({ email: 'outsider@example.test' }), 403],
  ]
  for (const [jwt, status] of cases) {
    const fixture = handlerFixture()
    const response = await fixture.handler(await request({ jwt }))
    assert.equal(response.status, status)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.equal(fixture.calls.repositoryFactory, 0)
    assert.equal(fixture.calls.storageFactory, 0)
    assert.equal(fixture.calls.reads, 0)
    assert.equal(fixture.calls.gets.length, 0)
  }
})

test('unauthorized Pages request never resolves Preview D1, R2, or Worker bindings', async () => {
  const calls = { database: 0, bucket: 0, worker: 0 }
  const env = environment()
  Object.defineProperties(env, {
    GALLERY_DB: { get() { calls.database += 1; throw new Error('D1 getter forbidden') } },
    GALLERY_BUCKET: { get() { calls.bucket += 1; throw new Error('R2 getter forbidden') } },
    GALLERY_IMAGE_PROCESSOR: { get() { calls.worker += 1; throw new Error('Worker getter forbidden') } },
  })
  const response = await onRequest({ request: await request({ jwt: null }), env })
  assert.equal(response.status, 401)
  assert.deepEqual(calls, { database: 0, bucket: 0, worker: 0 })
})

test('method, exact path, photo identity, query, and Range reject before dependency creation', async () => {
  const cases = [
    await request({ method: 'POST' }),
    await request({ path: '/api/admin/gallery/photos/photo_invalid/preview' }),
    await request({ path: `/api/admin/gallery/photos/${PHOTO_ID}/preview/` }),
    await request({ path: `/api/admin/gallery/photos/${PHOTO_ID}/preview/extra` }),
    await request({ path: `/api/admin/gallery/photos/${PHOTO_ID}/preview?key=${encodeURIComponent(OBJECT_KEY)}` }),
    await request({ headers: { range: 'bytes=0-3' } }),
  ]
  const fixture = handlerFixture()
  for (const input of cases) {
    const response = await fixture.handler(input)
    assert.ok(response.status === 400 || response.status === 405)
    assert.notEqual(response.status, 206)
  }
  assert.equal(fixture.calls.repositoryFactory, 0)
  assert.equal(fixture.calls.storageFactory, 0)
})

test('non-eligible preview returns 404 and missing READY object returns 503 without fallback', async () => {
  for (const [setup, status] of [
    [{ reads: [{ kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' }] }, 404],
    [{ bytes: null }, 503],
  ]) {
    const fixture = handlerFixture(setup)
    const response = await fixture.handler(await request())
    assert.equal(response.status, status)
    const text = await response.text()
    assert.equal(text.includes(OBJECT_KEY), false)
    assert.equal(fixture.calls.gets.length <= 1, true)
  }
})

test('malformed identity and invalid WebP content fail closed without alternate object reads', async () => {
  const malformed = handlerFixture({ reads: [found({ preview: readyPreview({ objectKey: `originals/${PHOTO_ID}.jpg` }) })] })
  assert.equal((await malformed.handler(await request())).status, 503)
  assert.equal(malformed.calls.gets.length, 0)

  for (const bytes of [new ArrayBuffer(0), new Uint8Array(12).buffer, new Uint8Array(13).buffer]) {
    const fixture = handlerFixture({ bytes })
    assert.equal((await fixture.handler(await request())).status, 503)
    assert.deepEqual(fixture.calls.gets, [OBJECT_KEY])
  }
})

test('authorization identity change after R2 GET returns 404 and never serves stale bytes', async () => {
  for (const changed of [
    found({ revision: 3 }),
    found({ preview: readyPreview({ attemptId: 'attempt_123e4567-e89b-42d3-a456-426614174003', objectKey: `admin-preview/${PHOTO_ID}/v2/attempt_123e4567-e89b-42d3-a456-426614174003/preview.webp` }) }),
    { kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' },
  ]) {
    const fixture = handlerFixture({ reads: [found(), changed] })
    const response = await fixture.handler(await request())
    assert.equal(response.status, 404)
    assert.deepEqual(fixture.calls.gets, [OBJECT_KEY])
  }
})

test('D1 and R2 failures return fixed safe 503 without private identity leakage', async () => {
  const d1 = handlerFixture({ readError: new Error(`D1 failed for ${OBJECT_KEY}`) })
  const d1Response = await d1.handler(await request())
  assert.equal(d1Response.status, 503)
  assert.equal((await d1Response.text()).includes(OBJECT_KEY), false)

  const r2 = handlerFixture()
  r2.handler = createGalleryAdminPendingPhotoPreviewHandler({
    environment: environment(), createRepository: () => ({
      async getReadyPreviewForAdmin() { return found() },
      async getPendingPhotoForPreview() { throw new Error('forbidden') },
      async getCurrentPreviewState() { throw new Error('forbidden') },
    }),
    createStorage: () => ({ async get() { throw new Error(`R2 failed for ${OBJECT_KEY}`) } }),
  })
  const r2Response = await r2.handler(await request())
  assert.equal(r2Response.status, 503)
  assert.equal((await r2Response.text()).includes(OBJECT_KEY), false)
})

test('Pages route uses only Preview D1 and private R2 with two reads and one exact GET', async () => {
  const calls = { prepare: 0, first: 0, get: [], put: 0, delete: 0, worker: 0 }
  const row = readyD1Projection()
  const env = environment({
    GALLERY_DB: {
      prepare(sql) {
        calls.prepare += 1
        assert.match(sql, /current\.status = 'READY'/u)
        assert.match(sql, /photo\.status = 'pending'/u)
        return { bind(value) { assert.equal(value, PHOTO_ID); return { async first() { calls.first += 1; return row } } } }
      },
    },
    GALLERY_BUCKET: {
      async get(key) { calls.get.push(key); return { async arrayBuffer() { return webpBytes() } } },
      put() { calls.put += 1 }, delete() { calls.delete += 1 },
    },
    GALLERY_IMAGE_PROCESSOR: { fetch() { calls.worker += 1 } },
  })
  const response = await onRequest({ request: await request(), env })
  assert.equal(response.status, 200)
  assert.equal(calls.prepare, 2)
  assert.equal(calls.first, 2)
  assert.deepEqual(calls.get, [OBJECT_KEY])
  assert.equal(calls.put, 0)
  assert.equal(calls.delete, 0)
  assert.equal(calls.worker, 0)
})

test('route and exact Preview allowlists expose only the approved Access-protected path', async () => {
  const routeSource = await readFile(new URL('../gallery-preview/functions/api/admin/gallery/photos/[photoId]/preview.ts', import.meta.url), 'utf8')
  const handlerSource = await readFile(new URL('../gallery-preview/functions/_lib/galleryAdminPendingPhotoPreviewHandler.ts', import.meta.url), 'utf8')
  const routes = JSON.parse(await readFile(new URL('../public/_routes.json', import.meta.url), 'utf8'))
  assert.deepEqual(routes.include.slice(-2), [
    '/api/admin/gallery/photos/*/preview',
    '/api/admin/gallery/photos/*/preview/generate',
  ])
  assert.match(routeSource, /GalleryAdminPreviewRepository\(env\.GALLERY_DB\)/u)
  assert.match(routeSource, /GalleryR2Storage\(env\.GALLERY_BUCKET\)/u)
  assert.match(handlerSource, /authenticateGalleryAdmin/u)
  for (const forbidden of ['GALLERY_IMAGE_PROCESSOR', '.put(', '.delete(', 'getPublicPhoto(', 'originals/']) {
    assert.equal(`${routeSource}\n${handlerSource}`.includes(forbidden), false, forbidden)
  }
})

function readyD1Projection() {
  return {
    photo_id: PHOTO_ID, photo_status: 'pending',
    current_photo_id: PHOTO_ID, current_version: 2, current_status: 'READY',
    current_attempt_id: ATTEMPT_ID, current_object_key: OBJECT_KEY,
    current_source_sha256: SHA256, current_claimed_source_sha256: SHA256,
    current_mime_type: 'image/webp', current_byte_length: 12,
    current_width: 480, current_height: 320, current_error_code: null,
    current_revision: 2, current_created_at: CREATED_AT,
    current_updated_at: COMPLETED_AT, current_completed_at: COMPLETED_AT,
    history_photo_id: PHOTO_ID, history_version: 2, history_attempt_id: ATTEMPT_ID,
    history_exact_object_key: OBJECT_KEY, history_attempt_status: 'READY',
    history_source_sha256: SHA256, history_claimed_source_sha256: SHA256,
    history_put_outcome: 'STORED', history_created_at: CREATED_AT,
    history_updated_at: COMPLETED_AT, history_completed_at: COMPLETED_AT,
  }
}
