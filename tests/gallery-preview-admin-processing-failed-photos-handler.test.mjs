import assert from 'node:assert/strict'
import test from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

import {
  createGalleryAdminProcessingFailedPhotosHandler,
  decodeGalleryAdminProcessingFailedPhotoCursor,
  encodeGalleryAdminProcessingFailedPhotoCursor,
} from '../gallery-preview/functions/_lib/galleryAdminProcessingFailedPhotosHandler.ts'

const ISSUER = 'https://processing-failed-list-test.cloudflareaccess.com'
const AUDIENCE = 'processing-failed-list-audience'
const EMAIL = 'admin@example.test'
const PHOTO_ID = 'photo_00000000-0000-4000-8000-000000000001'
const CREATED_AT = '2026-10-20T00:00:00.000Z'
const { publicKey, privateKey } = await generateKeyPair('RS256')
const { privateKey: invalidPrivateKey } = await generateKeyPair('RS256')
const jwk = await exportJWK(publicKey); jwk.kid = 'processing-failed-list-key'; jwk.alg = 'RS256'
const originalFetch = globalThis.fetch
globalThis.fetch = async (input, init) => String(input) === `${ISSUER}/cdn-cgi/access/certs`
  ? Response.json({ keys: [jwk] }) : originalFetch(input, init)
test.after(() => { globalThis.fetch = originalFetch })

function environment() { return { GALLERY_ACCESS_TEAM_DOMAIN: ISSUER, GALLERY_ACCESS_AUD: AUDIENCE, GALLERY_ACCESS_ADMIN_EMAILS: EMAIL } }
function photo(overrides = {}) { return { photoId: PHOTO_ID, status: 'processing_failed', takenDate: '2026-10-20',
  photographerName: 'Photographer', stadium: null, description: null, createdAt: CREATED_AT,
  updatedAt: '2026-10-21T00:00:00.000Z', processingErrorCode: 'IMAGE_PROCESSING_FAILED', ...overrides } }
function repository(result = { photos: [photo()], hasMore: false }) {
  return { calls: [], async listProcessingFailedPhotos(options) { this.calls.push(options); return result } }
}
async function token(overrides = {}) { return new SignJWT({ email: overrides.email ?? EMAIL, type: 'app' })
  .setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).setIssuer(ISSUER)
  .setAudience(overrides.audience ?? AUDIENCE).setIssuedAt().setExpirationTime('5m')
  .sign(overrides.privateKey ?? privateKey) }
async function request(path = '/api/admin/gallery/photos/processing-failed', options = {}) {
  const headers = new Headers(options.headers)
  if (options.auth !== false) headers.set('Cf-Access-Jwt-Assertion', options.jwt ?? await token(options))
  return new Request(`https://gallery-preview.example.test${path}`, { method: options.method ?? 'GET', headers })
}

test('Access authentication is first for missing, invalid, and non-allowlisted identities', async () => {
  for (const options of [
    { auth: false }, { auth: false, headers: { 'Cf-Access-Jwt-Assertion': 'invalid' } },
    { privateKey: invalidPrivateKey }, { email: 'outsider@example.test' },
  ]) {
    let repositoryCreations = 0
    const handler = createGalleryAdminProcessingFailedPhotosHandler({ environment: environment(),
      createRepository: () => { repositoryCreations += 1; return repository() } })
    const response = await handler(await request('/wrong?limit=bad', { ...options, method: 'POST' }))
    assert.ok([401, 403].includes(response.status)); assert.equal(repositoryCreations, 0)
  }
})

test('exact GET path and exact query schema are enforced', async () => {
  const cases = [
    ['/api/admin/gallery/photos/processing-failed', { method: 'POST' }],
    ['/api/admin/gallery/photos/processing-failed/', {}], ['/api/admin/gallery/photos/processing-failed/extra', {}],
    ['/api/admin/gallery/photos/processing-failed?unknown=1', {}],
    ['/api/admin/gallery/photos/processing-failed?limit=1&limit=2', {}],
    ['/api/admin/gallery/photos/processing-failed?cursor=a&cursor=b', {}],
  ]
  for (const [path, options] of cases) {
    let repositoryCreations = 0
    const handler = createGalleryAdminProcessingFailedPhotosHandler({ environment: environment(),
      createRepository: () => { repositoryCreations += 1; return repository() } })
    const response = await handler(await request(path, options))
    assert.equal(response.status, options.method ? 405 : 400); assert.equal(repositoryCreations, 0)
  }
})

test('limit defaults to 20, accepts boundaries, and rejects noncanonical values', async () => {
  for (const [raw, expected] of [[null, 20], ['1', 1], ['50', 50]]) {
    const repo = repository({ photos: [], hasMore: false })
    const handler = createGalleryAdminProcessingFailedPhotosHandler({ environment: environment(), createRepository: () => repo })
    const suffix = raw === null ? '' : `?limit=${raw}`
    assert.equal((await handler(await request(`/api/admin/gallery/photos/processing-failed${suffix}`))).status, 200)
    assert.equal(repo.calls[0].limit, expected)
  }
  for (const raw of ['0', '51', '-1', '1.5', '1e1', '%201', '01', '']) {
    const repo = repository(); const handler = createGalleryAdminProcessingFailedPhotosHandler({ environment: environment(), createRepository: () => repo })
    assert.equal((await handler(await request(`/api/admin/gallery/photos/processing-failed?limit=${raw}`))).status, 400)
    assert.equal(repo.calls.length, 0)
  }
})

test('cursor codec is canonical and malformed or tampered cursors fail closed', async () => {
  const cursor = encodeGalleryAdminProcessingFailedPhotoCursor({ createdAt: CREATED_AT, photoId: PHOTO_ID })
  assert.deepEqual(decodeGalleryAdminProcessingFailedPhotoCursor(cursor), { createdAt: CREATED_AT, photoId: PHOTO_ID })
  const repo = repository({ photos: [], hasMore: false })
  const handler = createGalleryAdminProcessingFailedPhotosHandler({ environment: environment(), createRepository: () => repo })
  assert.equal((await handler(await request(`/api/admin/gallery/photos/processing-failed?cursor=${cursor}`))).status, 200)
  const noncanonical = Buffer.from(JSON.stringify({ photoId: PHOTO_ID, createdAt: CREATED_AT, v: 1 })).toString('base64url')
  for (const raw of ['', `${cursor}=`, noncanonical, 'a'.repeat(257), "' OR 1=1", '%%%%']) {
    const localRepo = repository(); const localHandler = createGalleryAdminProcessingFailedPhotosHandler({ environment: environment(), createRepository: () => localRepo })
    assert.equal((await localHandler(await request(`/api/admin/gallery/photos/processing-failed?cursor=${encodeURIComponent(raw)}`))).status, 400)
    assert.equal(localRepo.calls.length, 0)
  }
})

test('response projection is exact, private no-store, and repository failures are safely mapped', async () => {
  const safeRepo = repository({ photos: [photo()], hasMore: true })
  const response = await createGalleryAdminProcessingFailedPhotosHandler({ environment: environment(), createRepository: () => safeRepo })(await request())
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(Object.keys(body.data.photos[0]), [
    'photoId', 'status', 'takenDate', 'photographerName', 'stadium', 'description',
    'createdAt', 'updatedAt', 'processingErrorCode',
  ])
  assert.deepEqual(decodeGalleryAdminProcessingFailedPhotoCursor(body.data.nextCursor), { createdAt: CREATED_AT, photoId: PHOTO_ID })
  assert.equal(response.headers.get('cache-control'), 'no-store')
  for (const bad of [
    repository({ photos: [{ ...photo(), originalObjectKey: 'secret' }], hasMore: false }),
    repository({ photos: [{ ...photo(), mediaUrl: 'https://bucket.example/x' }], hasMore: false }),
    repository({ photos: [{ ...photo(), status: 'pending' }], hasMore: false }),
    repository({ photos: [{ ...photo(), processingErrorCode: 'raw exception text' }], hasMore: false }),
    { async listProcessingFailedPhotos() { throw new Error('private SQL detail') } },
  ]) {
    const failed = await createGalleryAdminProcessingFailedPhotosHandler({ environment: environment(), createRepository: () => bad })(await request())
    assert.equal(failed.status, 503); assert.equal((await failed.text()).includes('private SQL detail'), false)
  }
})

test('keyset order is validated without claiming cross-request snapshot consistency', async () => {
  const outOfOrder = repository({ photos: [photo({
    photoId: 'photo_00000000-0000-4000-8000-000000000002', createdAt: '2026-10-21T00:00:00.000Z',
    updatedAt: '2026-10-22T00:00:00.000Z',
  }), photo()], hasMore: false })
  const handler = createGalleryAdminProcessingFailedPhotosHandler({ environment: environment(), createRepository: () => outOfOrder })
  assert.equal((await handler(await request())).status, 503)
  // Stable for an unchanged result set; concurrent state changes are not a D1 snapshot guarantee.
})
