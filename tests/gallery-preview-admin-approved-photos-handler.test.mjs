import assert from 'node:assert/strict'
import test from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

import {
  createGalleryAdminApprovedPhotosHandler,
  decodeGalleryAdminApprovedPhotoCursor,
  encodeGalleryAdminApprovedPhotoCursor,
} from '../gallery-preview/functions/_lib/galleryAdminApprovedPhotosHandler.ts'

const ISSUER = 'https://approved-list-test.cloudflareaccess.com'
const AUDIENCE = 'approved-list-audience'
const EMAIL = 'admin@example.test'
const PHOTO_ID = 'photo_00000000-0000-4000-8000-000000000001'
const PUBLISHED_AT = '2026-10-24T00:00:00.000Z'
const { publicKey, privateKey } = await generateKeyPair('RS256')
const { privateKey: invalidPrivateKey } = await generateKeyPair('RS256')
const jwk = await exportJWK(publicKey); jwk.kid = 'approved-list-key'; jwk.alg = 'RS256'
const originalFetch = globalThis.fetch
globalThis.fetch = async (input, init) => String(input) === `${ISSUER}/cdn-cgi/access/certs`
  ? Response.json({ keys: [jwk] }) : originalFetch(input, init)
test.after(() => { globalThis.fetch = originalFetch })

function environment() { return { GALLERY_ACCESS_TEAM_DOMAIN: ISSUER, GALLERY_ACCESS_AUD: AUDIENCE, GALLERY_ACCESS_ADMIN_EMAILS: EMAIL } }
function photo(overrides = {}) { return { photoId: PHOTO_ID, status: 'approved', takenDate: '2026-10-20',
  photographerName: '攝影者', stadium: null, description: null, publishedAt: PUBLISHED_AT, activeVersion: 1, ...overrides } }
function repository(result = { photos: [photo()], hasMore: false }) {
  return { calls: [], async listApprovedPhotos(options) { this.calls.push(options); return result } }
}
async function token(overrides = {}) {
  return new SignJWT({ email: overrides.email ?? EMAIL, type: 'app' })
    .setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).setIssuer(ISSUER)
    .setAudience(overrides.audience ?? AUDIENCE).setIssuedAt().setExpirationTime('5m')
    .sign(overrides.privateKey ?? privateKey)
}
async function request(path = '/api/admin/gallery/photos/approved', options = {}) {
  const headers = new Headers(options.headers)
  if (options.auth !== false) headers.set('Cf-Access-Jwt-Assertion', options.jwt ?? await token(options))
  return new Request(`https://gallery-preview.example.test${path}`, { method: options.method ?? 'GET', headers })
}

test('Access authentication is first for missing, invalid, and non-allowlisted identities', async () => {
  for (const options of [
    { auth: false }, { auth: false, headers: { 'Cf-Access-Jwt-Assertion': 'invalid' } },
    { privateKey: invalidPrivateKey }, { email: 'outsider@example.test' },
  ]) {
    const repo = repository()
    const handler = createGalleryAdminApprovedPhotosHandler({ environment: environment(), createRepository: () => repo })
    const response = await handler(await request('/wrong?limit=bad', { ...options, method: 'POST' }))
    assert.ok([401, 403].includes(response.status)); assert.equal(repo.calls.length, 0)
  }
})

test('exact GET path and exact query schema are enforced', async () => {
  const cases = [
    ['/api/admin/gallery/photos/approved', { method: 'POST' }],
    ['/api/admin/gallery/photos/approved/', {}], ['/api/admin/gallery/photos/approved/extra', {}],
    ['/api/admin/gallery/photos/approved?unknown=1', {}],
    ['/api/admin/gallery/photos/approved?limit=1&limit=2', {}],
    ['/api/admin/gallery/photos/approved?cursor=a&cursor=b', {}],
  ]
  for (const [path, options] of cases) {
    const repo = repository(); const handler = createGalleryAdminApprovedPhotosHandler({ environment: environment(), createRepository: () => repo })
    const response = await handler(await request(path, options))
    assert.equal(response.status, options.method ? 405 : 400); assert.equal(repo.calls.length, 0)
  }
})

test('limit defaults to 20, accepts boundaries, and rejects noncanonical values', async () => {
  for (const [raw, expected] of [[null, 20], ['1', 1], ['50', 50]]) {
    const repo = repository({ photos: [], hasMore: false })
    const handler = createGalleryAdminApprovedPhotosHandler({ environment: environment(), createRepository: () => repo })
    const response = await handler(await request(`/api/admin/gallery/photos/approved${raw === null ? '' : `?limit=${raw}`}`))
    assert.equal(response.status, 200); assert.equal(repo.calls[0].limit, expected)
  }
  for (const raw of ['0', '51', '-1', '1.5', '1e1', '%201', '01', '']) {
    const repo = repository(); const handler = createGalleryAdminApprovedPhotosHandler({ environment: environment(), createRepository: () => repo })
    assert.equal((await handler(await request(`/api/admin/gallery/photos/approved?limit=${raw}`))).status, 400)
    assert.equal(repo.calls.length, 0)
  }
})

test('cursor codec is canonical and malformed or tampered cursors fail closed', async () => {
  const cursor = encodeGalleryAdminApprovedPhotoCursor({ publishedAt: PUBLISHED_AT, photoId: PHOTO_ID })
  assert.deepEqual(decodeGalleryAdminApprovedPhotoCursor(cursor), { publishedAt: PUBLISHED_AT, photoId: PHOTO_ID })
  const repo = repository({ photos: [], hasMore: false })
  const handler = createGalleryAdminApprovedPhotosHandler({ environment: environment(), createRepository: () => repo })
  assert.equal((await handler(await request(`/api/admin/gallery/photos/approved?cursor=${cursor}`))).status, 200)
  assert.deepEqual(repo.calls[0].cursor, { publishedAt: PUBLISHED_AT, photoId: PHOTO_ID })
  const noncanonical = Buffer.from(JSON.stringify({ photoId: PHOTO_ID, publishedAt: PUBLISHED_AT, v: 1 })).toString('base64url')
  for (const raw of ['', `${cursor}=`, noncanonical, 'a'.repeat(257), "' OR 1=1", '%%%%']) {
    const localRepo = repository(); const localHandler = createGalleryAdminApprovedPhotosHandler({ environment: environment(), createRepository: () => localRepo })
    assert.equal((await localHandler(await request(`/api/admin/gallery/photos/approved?cursor=${encodeURIComponent(raw)}`))).status, 400)
    assert.equal(localRepo.calls.length, 0)
  }
})

test('response projection is exact and rejects secrets, URLs, malformed rows, or repository failures', async () => {
  const safeRepo = repository({ photos: [photo()], hasMore: true })
  const handler = createGalleryAdminApprovedPhotosHandler({ environment: environment(), createRepository: () => safeRepo })
  const response = await handler(await request())
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(Object.keys(body.data.photos[0]), [
    'photoId', 'status', 'takenDate', 'photographerName', 'stadium', 'description', 'publishedAt', 'activeVersion',
  ])
  assert.deepEqual(decodeGalleryAdminApprovedPhotoCursor(body.data.nextCursor), { publishedAt: PUBLISHED_AT, photoId: PHOTO_ID })
  assert.equal(response.headers.get('cache-control'), 'no-store')
  for (const bad of [
    repository({ photos: [{ ...photo(), originalObjectKey: 'secret' }], hasMore: false }),
    repository({ photos: [{ ...photo(), mediaUrl: 'https://bucket.example/x' }], hasMore: false }),
    repository({ photos: [{ ...photo(), status: 'hidden' }], hasMore: false }),
    { async listApprovedPhotos() { throw new Error('private SQL detail') } },
  ]) {
    const failed = await createGalleryAdminApprovedPhotosHandler({ environment: environment(), createRepository: () => bad })(await request())
    assert.equal(failed.status, 503); assert.equal((await failed.text()).includes('private SQL detail'), false)
  }
})

test('keyset order is validated and no snapshot consistency is falsely promised', async () => {
  const outOfOrder = repository({ photos: [photo(), photo({
    photoId: 'photo_00000000-0000-4000-8000-000000000002', publishedAt: '2026-10-25T00:00:00.000Z',
  })], hasMore: false })
  const handler = createGalleryAdminApprovedPhotosHandler({ environment: environment(), createRepository: () => outOfOrder })
  assert.equal((await handler(await request())).status, 503)
  // Keyset pagination is stable for an unchanged result set. Concurrent status or publication
  // changes are intentionally not represented as a D1 snapshot guarantee.
})
