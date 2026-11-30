import assert from 'node:assert/strict'
import test from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

import {
  createGalleryAdminPendingPhotosHandler,
  decodeGalleryAdminPendingPhotoCursor,
  encodeGalleryAdminPendingPhotoCursor,
} from '../gallery-preview/functions/_lib/galleryAdminPendingPhotosHandler.ts'

const ISSUER = 'https://pending-list-test.cloudflareaccess.com'
const AUDIENCE = 'pending-list-audience'
const EMAIL = 'admin@example.test'
const PHOTO_ID = 'photo_00000000-0000-4000-8000-000000000001'
const SUBMISSION_ID = 'submission_00000000-0000-4000-8000-000000000001'
const CREATED_AT = '2026-10-24T00:00:00.000Z'
const { publicKey, privateKey } = await generateKeyPair('RS256')
const jwk = await exportJWK(publicKey); jwk.kid = 'pending-list-key'; jwk.alg = 'RS256'
const originalFetch = globalThis.fetch
globalThis.fetch = async (input, init) => String(input) === `${ISSUER}/cdn-cgi/access/certs`
  ? Response.json({ keys: [jwk] }) : originalFetch(input, init)
test.after(() => { globalThis.fetch = originalFetch })

function environment(overrides = {}) {
  return { GALLERY_ACCESS_TEAM_DOMAIN: ISSUER, GALLERY_ACCESS_AUD: AUDIENCE, GALLERY_ACCESS_ADMIN_EMAILS: EMAIL, ...overrides }
}

function photo(overrides = {}) {
  return { photoId: PHOTO_ID, submissionId: SUBMISSION_ID, status: 'pending', takenDate: '2026-10-20',
    photographerName: '攝影者', stadium: null, description: null, createdAt: CREATED_AT, ...overrides }
}

function repository(result = { photos: [photo()], hasMore: false }) {
  return { calls: [], async listPendingPhotos(options) { this.calls.push(options); return result } }
}

async function jwt() {
  return new SignJWT({ email: EMAIL, type: 'app' }).setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
    .setIssuer(ISSUER).setAudience(AUDIENCE).setIssuedAt().setExpirationTime('5m').sign(privateKey)
}

async function request(path = '/api/admin/gallery/photos', options = {}) {
  const headers = new Headers(options.headers)
  if (options.auth !== false) headers.set('Cf-Access-Jwt-Assertion', await jwt())
  return new Request(`https://gallery-preview.example.test${path}`, { method: options.method ?? 'GET', headers })
}

test('Access authentication is first and failure performs zero repository reads', async () => {
  const repo = repository()
  const handler = createGalleryAdminPendingPhotosHandler({ environment: environment(), repository: repo })
  const missing = await handler(await request('/wrong?status=approved', { auth: false, method: 'POST' }))
  assert.equal(missing.status, 401); assert.equal(repo.calls.length, 0)
  assert.equal(missing.headers.get('x-gallery-preview-diagnostic-capability'), null)
  const invalid = await handler(await request('/', { auth: false, headers: { 'Cf-Access-Jwt-Assertion': 'invalid' } }))
  assert.equal(invalid.status, 401); assert.equal(repo.calls.length, 0)
})

test('Preview-only capability is emitted only after successful authentication on HTTP 200', async () => {
  const enabled = environment({ GALLERY_ENVIRONMENT: 'preview-test', GALLERY_DIAGNOSTICS_ENABLED: 'true' })
  const handler = createGalleryAdminPendingPhotosHandler({
    environment: enabled, repository: repository({ photos: [], hasMore: false }),
  })
  const response = await handler(await request())
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('x-gallery-preview-diagnostic-capability'), 'v1')
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')

  const disabled = createGalleryAdminPendingPhotosHandler({
    environment: environment({ GALLERY_ENVIRONMENT: 'preview-test', GALLERY_DIAGNOSTICS_ENABLED: 'false' }),
    repository: repository({ photos: [], hasMore: false }),
  })
  assert.equal((await disabled(await request())).headers.get('x-gallery-preview-diagnostic-capability'), null)

  const misconfigured = createGalleryAdminPendingPhotosHandler({
    environment: environment({ GALLERY_ACCESS_AUD: undefined, GALLERY_ENVIRONMENT: 'preview-test', GALLERY_DIAGNOSTICS_ENABLED: 'true' }),
    repository: repository({ photos: [], hasMore: false }),
  })
  const rejected = await misconfigured(await request())
  assert.equal(rejected.status, 503)
  assert.equal(rejected.headers.get('x-gallery-preview-diagnostic-capability'), null)

  const hostile = environment({ GALLERY_DIAGNOSTICS_ENABLED: 'true' })
  Object.defineProperty(hostile, 'GALLERY_ENVIRONMENT', {
    enumerable: true, get() { throw new Error('PRIVATE_ENVIRONMENT_VALUE') },
  })
  const contained = createGalleryAdminPendingPhotosHandler({
    environment: hostile, repository: repository({ photos: [], hasMore: false }),
  })
  const containedResponse = await contained(await request())
  assert.equal(containedResponse.status, 200)
  assert.equal(containedResponse.headers.get('x-gallery-preview-diagnostic-capability'), null)
})

test('GET exact path is required and query schema is exact', async () => {
  const cases = [
    ['/api/admin/gallery/photos', { method: 'POST' }],
    ['/api/admin/gallery/photos/', {}], ['/api/admin/gallery/photos/extra', {}],
    ['/api/admin/gallery/photos?unknown=1', {}], ['/api/admin/gallery/photos?status=pending', {}],
    ['/api/admin/gallery/photos?limit=1&limit=2', {}], ['/api/admin/gallery/photos?cursor=a&cursor=b', {}],
  ]
  for (const [path, options] of cases) {
    const repo = repository(); const handler = createGalleryAdminPendingPhotosHandler({ environment: environment(), repository: repo })
    const response = await handler(await request(path, options))
    assert.equal(response.status, options.method ? 405 : 400, path); assert.equal(repo.calls.length, 0)
  }
})

test('limit defaults to 25, accepts 1 and 50, and rejects noncanonical values', async () => {
  for (const [raw, expected] of [[null, 25], ['1', 1], ['50', 50]]) {
    const repo = repository({ photos: [], hasMore: false })
    const handler = createGalleryAdminPendingPhotosHandler({ environment: environment(), repository: repo })
    const response = await handler(await request(`/api/admin/gallery/photos${raw === null ? '' : `?limit=${raw}`}`))
    assert.equal(response.status, 200); assert.equal(repo.calls[0].limit, expected)
  }
  for (const raw of ['0', '51', '-1', '1.5', '1e1', '%201', '01', '']) {
    const repo = repository(); const handler = createGalleryAdminPendingPhotosHandler({ environment: environment(), repository: repo })
    assert.equal((await handler(await request(`/api/admin/gallery/photos?limit=${raw}`))).status, 400, raw)
    assert.equal(repo.calls.length, 0)
  }
})

test('cursor codec is canonical and handler accepts only strict cursor values', async () => {
  const cursor = encodeGalleryAdminPendingPhotoCursor({ createdAt: CREATED_AT, photoId: PHOTO_ID })
  assert.deepEqual(decodeGalleryAdminPendingPhotoCursor(cursor), { createdAt: CREATED_AT, photoId: PHOTO_ID })
  const repo = repository({ photos: [], hasMore: false })
  const handler = createGalleryAdminPendingPhotosHandler({ environment: environment(), repository: repo })
  assert.equal((await handler(await request(`/api/admin/gallery/photos?cursor=${cursor}`))).status, 200)
  assert.deepEqual(repo.calls[0].cursor, { createdAt: CREATED_AT, photoId: PHOTO_ID })
  const noncanonical = Buffer.from(JSON.stringify({ photoId: PHOTO_ID, createdAt: CREATED_AT, v: 1 })).toString('base64url')
  for (const raw of ['', `${cursor}=`, noncanonical, 'a'.repeat(257), "' OR status='approved", '%%%%']) {
    const localRepo = repository(); const localHandler = createGalleryAdminPendingPhotosHandler({ environment: environment(), repository: localRepo })
    assert.equal((await localHandler(await request(`/api/admin/gallery/photos?cursor=${encodeURIComponent(raw)}`))).status, 400, raw)
    assert.equal(localRepo.calls.length, 0)
  }
})

test('safe response projection emits only approved fields and a cursor from the last visible row', async () => {
  const unsafe = { ...photo(), originalObjectKey: 'private/key', uploadTokenHash: 'secret', revision: 9 }
  const repo = repository({ photos: [unsafe], hasMore: true })
  const handler = createGalleryAdminPendingPhotosHandler({ environment: environment(), repository: repo })
  const response = await handler(await request())
  assert.equal(response.status, 503)

  const safeRepo = repository({ photos: [photo()], hasMore: true })
  const safeHandler = createGalleryAdminPendingPhotosHandler({ environment: environment(), repository: safeRepo })
  const safeResponse = await safeHandler(await request())
  assert.equal(safeResponse.status, 200)
  const body = await safeResponse.json()
  assert.deepEqual(Object.keys(body.data.photos[0]), [
    'photoId', 'submissionId', 'status', 'takenDate', 'photographerName', 'stadium', 'description', 'createdAt',
  ])
  assert.deepEqual(decodeGalleryAdminPendingPhotoCursor(body.data.nextCursor), { createdAt: CREATED_AT, photoId: PHOTO_ID })
  assert.equal(safeResponse.headers.get('cache-control'), 'no-store')
  assert.equal(safeResponse.headers.get('x-content-type-options'), 'nosniff')
})

test('repository failures and malformed results return a fixed safe 503', async () => {
  for (const repo of [
    { async listPendingPhotos() { throw new Error('private D1 SQL') } },
    repository({ photos: [{ ...photo(), status: 'approved' }], hasMore: false }),
    repository({ photos: [photo()], hasMore: false, secret: 'leak' }),
  ]) {
    const handler = createGalleryAdminPendingPhotosHandler({ environment: environment(), repository: repo })
    const response = await handler(await request())
    assert.equal(response.status, 503)
    const encoded = await response.text()
    assert.equal(encoded.includes('private D1 SQL'), false); assert.equal(encoded.includes('secret'), false)
    assert.match(encoded, /INTERNAL_ERROR/)
  }
})

test('handler has no route registration or Production, R2, Image Worker, or GalleryService dependency', async () => {
  const source = await import('node:fs/promises').then(({ readFile }) => readFile(
    new URL('../gallery-preview/functions/_lib/galleryAdminPendingPhotosHandler.ts', import.meta.url), 'utf8'))
  for (const forbidden of ['onRequest', 'CF_ACCESS_', 'GALLERY_BUCKET', 'GALLERY_IMAGE_PROCESSOR', 'GalleryService', '.put(', '.delete(']) {
    assert.equal(source.includes(forbidden), false, forbidden)
  }
})
