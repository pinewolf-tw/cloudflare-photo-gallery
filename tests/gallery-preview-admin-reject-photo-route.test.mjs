import assert from 'node:assert/strict'
import test from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

import { createGalleryAdminRejectPhotoHandler } from '../gallery-preview/functions/_lib/galleryAdminRejectPhotoHandler.ts'
import { onRequest } from '../gallery-preview/functions/api/admin/gallery/photos/[photoId]/reject.ts'
import { GalleryServiceError } from '../src/gallery/serviceTypes.ts'

const ISSUER = 'https://reject-route-test.cloudflareaccess.com'
const AUDIENCE = 'reject-route-audience'
const EMAIL = 'admin@example.test'
const PHOTO_ID = 'photo_00000000-0000-4000-8000-000000000001'
const PATH = `/api/admin/gallery/photos/${PHOTO_ID}/reject`
const IDEMPOTENCY_KEY = 'reject-request-0001'
const { publicKey, privateKey } = await generateKeyPair('RS256')
const { privateKey: invalidPrivateKey } = await generateKeyPair('RS256')
const jwk = await exportJWK(publicKey)
jwk.kid = 'reject-route-key'
jwk.alg = 'RS256'

const originalFetch = globalThis.fetch
globalThis.fetch = async (input, init) => String(input) === `${ISSUER}/cdn-cgi/access/certs`
  ? Response.json({ keys: [jwk] })
  : originalFetch(input, init)
test.after(() => { globalThis.fetch = originalFetch })

function environment() {
  return {
    GALLERY_ACCESS_TEAM_DOMAIN: ISSUER,
    GALLERY_ACCESS_AUD: AUDIENCE,
    GALLERY_ACCESS_ADMIN_EMAILS: EMAIL,
    GALLERY_ENVIRONMENT: 'preview-test',
  }
}

async function token(options = {}) {
  return new SignJWT({ email: options.email ?? EMAIL, type: 'app' })
    .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
    .setIssuer(ISSUER)
    .setAudience(options.audience ?? AUDIENCE)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(options.privateKey ?? privateKey)
}

async function request(options = {}) {
  const headers = new Headers(options.headers)
  if (options.jwt !== null) headers.set('Cf-Access-Jwt-Assertion', options.jwt ?? await token())
  if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  return new Request(`https://gallery-preview.example.test${options.path ?? PATH}`, {
    method: options.method ?? 'POST',
    headers,
    body: options.method === 'GET' || options.body === null
      ? undefined
      : options.body ?? JSON.stringify({ idempotencyKey: IDEMPOTENCY_KEY }),
  })
}

function rejectedPhoto(overrides = {}) {
  return {
    id: PHOTO_ID,
    status: 'rejected',
    rejectedAt: '2026-10-28T00:00:00.000Z',
    purgeAfter: '2026-11-27T00:00:00.000Z',
    originalObjectKey: 'private/original/must-not-leak',
    originalSha256: 'secret-hash',
    lastMutationId: 'mutation-secret',
    ...overrides,
  }
}

function harness(implementation = async () => rejectedPhoto()) {
  const calls = { factory: 0, reject: [] }
  const handler = createGalleryAdminRejectPhotoHandler({
    environment: environment(),
    createService() {
      calls.factory += 1
      return {
        async rejectPhoto(...args) {
          calls.reject.push(args)
          return implementation(...args)
        },
      }
    },
  })
  return { calls, handler }
}

test('Access failure precedes Service Factory and all Preview mutation bindings', async () => {
  for (const jwt of [null, 'invalid', await token({ privateKey: invalidPrivateKey })]) {
    const { calls, handler } = harness()
    const response = await handler(await request({ jwt }))
    assert.equal(response.status, 401)
    assert.equal(calls.factory, 0)
    assert.equal(calls.reject.length, 0)
  }

  const routeEnvironment = environment()
  for (const name of ['GALLERY_DB', 'GALLERY_BUCKET', 'GALLERY_IMAGE_PROCESSOR']) {
    Object.defineProperty(routeEnvironment, name, {
      enumerable: true,
      get() { throw new Error(`${name} binding must not be read`) },
    })
  }
  const response = await onRequest({ request: await request({ jwt: null }), env: routeEnvironment })
  assert.equal(response.status, 401)
})

test('method, path, query, photo ID, Content-Type, JSON, and idempotency fail before factory creation', async () => {
  const cases = [
    { method: 'GET', body: null, status: 405 },
    { path: `${PATH}/`, status: 400 },
    { path: `${PATH}?retry=true`, status: 400 },
    { path: '/api/admin/gallery/photos/photo_invalid/reject', status: 400 },
    { headers: { 'content-type': 'text/plain' }, status: 415 },
    { body: '{', status: 400 },
    { body: JSON.stringify({}), status: 400 },
    { body: JSON.stringify({ idempotencyKey: 'short' }), status: 400 },
  ]
  for (const item of cases) {
    const { calls, handler } = harness()
    const response = await handler(await request(item))
    assert.equal(response.status, item.status)
    assert.equal(calls.factory, 0)
    assert.equal(calls.reject.length, 0)
  }
})

test('unsupported rejection reason and spoofed reviewer fields are rejected by the exact Service contract', async () => {
  for (const extra of [
    { reason: 'not supported' },
    { reason: '' },
    { reason: 123 },
    { reason: 'x'.repeat(2000) },
    { reviewerId: 'attacker' },
    { adminId: 'attacker' },
  ]) {
    const { calls, handler } = harness()
    const response = await handler(await request({
      body: JSON.stringify({ idempotencyKey: IDEMPOTENCY_KEY, ...extra }),
    }))
    assert.equal(response.status, 400)
    assert.equal(calls.factory, 0)
    assert.equal(calls.reject.length, 0)
  }
})

test('authorized reject uses verified email and returns only a safe rejected projection', async () => {
  const { calls, handler } = harness()
  const response = await handler(await request())
  assert.equal(response.status, 200)
  assert.deepEqual(calls.reject, [[PHOTO_ID, EMAIL, IDEMPOTENCY_KEY]])
  assert.deepEqual((await response.json()).data, {
    photoId: PHOTO_ID,
    status: 'rejected',
    rejectedAt: '2026-10-28T00:00:00.000Z',
    purgeAfter: '2026-11-27T00:00:00.000Z',
  })
  const encoded = await (await handler(await request())).text()
  for (const forbidden of ['private/original', 'secret-hash', 'mutation-secret']) {
    assert.equal(encoded.includes(forbidden), false)
  }
})

test('idempotent replay delegates once per request and returns the same result', async () => {
  const { calls, handler } = harness()
  const first = await handler(await request())
  const replay = await handler(await request())
  assert.equal(first.status, 200)
  assert.equal(replay.status, 200)
  assert.equal(calls.factory, 2)
  assert.equal(calls.reject.length, 2)
  assert.deepEqual(await first.json(), await replay.json())
})

test('approved-state conflict and unexpected Service failures fail closed without retry', async () => {
  for (const [error, expectedStatus] of [
    [new GalleryServiceError('REVIEW_CONFLICT', 'already approved'), 409],
    [new Error('private repository failure'), 503],
  ]) {
    let invocations = 0
    const { calls, handler } = harness(async () => {
      invocations += 1
      throw error
    })
    const response = await handler(await request())
    assert.equal(response.status, expectedStatus)
    assert.equal(invocations, 1)
    assert.equal(calls.factory, 1)
    assert.equal(calls.reject.length, 1)
    const encoded = await response.text()
    assert.equal(encoded.includes(error.message), false)
    assert.notEqual((JSON.parse(encoded).data ?? {}).status, 'rejected')
  }
})

test('non-rejected or malformed Service results never become successful responses', async () => {
  for (const result of [
    rejectedPhoto({ status: 'approved' }),
    rejectedPhoto({ rejectedAt: null }),
    rejectedPhoto({ purgeAfter: '2026-10-27T00:00:00.000Z' }),
  ]) {
    const { handler } = harness(async () => result)
    const response = await handler(await request())
    assert.equal(response.status, 503)
    assert.match(await response.text(), /INTERNAL_ERROR/u)
  }
})

test('Reject route is exact, Preview-only, and contains no retry, cleanup, Worker, or R2 operation', async () => {
  const { readFile } = await import('node:fs/promises')
  const routeSource = await readFile(
    new URL('../gallery-preview/functions/api/admin/gallery/photos/[photoId]/reject.ts', import.meta.url),
    'utf8',
  )
  const handlerSource = await readFile(
    new URL('../gallery-preview/functions/_lib/galleryAdminRejectPhotoHandler.ts', import.meta.url),
    'utf8',
  )
  const routes = JSON.parse(await readFile(new URL('../public/_routes.json', import.meta.url), 'utf8'))
  assert.deepEqual(routes.include, [

    '/api/gallery/photos',
    '/api/gallery/submissions',
    '/api/gallery/submissions/*/photos',
    '/api/gallery/submissions/*/finalize',
    '/gallery-media/*/*/*',
    '/api/admin/gallery/photos',
    '/api/admin/gallery/lifecycle',
    '/api/admin/gallery/photos/approved',
    '/api/admin/gallery/photos/processing-failed',
    '/api/admin/gallery/photos/*/approve',
    '/api/admin/gallery/photos/*/reject',
    '/api/admin/gallery/photos/*/hide',
    '/api/admin/gallery/photos/*/preview',
    '/api/admin/gallery/photos/*/preview/generate',
  ])
  assert.match(routeSource, /createGalleryPreviewService\(env\)/u)
  for (const forbidden of [
    'CF_ACCESS_', 'Production', 'AdminPreviewCoordinator', '.delete(', '.put(', 'retry', 'GALLERY_BUCKET',
    'GALLERY_IMAGE_PROCESSOR', 'approvePhoto(',
  ]) {
    assert.equal(`${routeSource}\n${handlerSource}`.includes(forbidden), false, forbidden)
  }
})
