import assert from 'node:assert/strict'
import test from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

import { onRequest } from '../gallery-preview/functions/api/admin/gallery/photos.ts'

const ISSUER = 'https://pending-route-test.cloudflareaccess.com'
const AUDIENCE = 'pending-route-audience'
const EMAIL = 'admin@example.test'
const PHOTO_ID = 'photo_00000000-0000-4000-8000-000000000001'
const SUBMISSION_ID = 'submission_00000000-0000-4000-8000-000000000001'
const { publicKey, privateKey } = await generateKeyPair('RS256')
const { privateKey: invalidPrivateKey } = await generateKeyPair('RS256')
const jwk = await exportJWK(publicKey)
jwk.kid = 'pending-route-key'
jwk.alg = 'RS256'

const originalFetch = globalThis.fetch
globalThis.fetch = async (input, init) => String(input) === `${ISSUER}/cdn-cgi/access/certs`
  ? Response.json({ keys: [jwk] })
  : originalFetch(input, init)
test.after(() => { globalThis.fetch = originalFetch })

function row() {
  return {
    id: PHOTO_ID,
    submission_id: SUBMISSION_ID,
    status: 'pending',
    taken_date: '2026-10-20',
    photographer_name: 'Photographer',
    stadium: null,
    description: 'Pending photo',
    created_at: '2026-10-24T00:00:00.000Z',
  }
}

function database(results = [row()], readError = null) {
  const calls = { prepare: 0, bind: 0, all: 0, mutations: 0, sql: null, values: null }
  return {
    calls,
    prepare(sql) {
      calls.prepare += 1
      calls.sql = sql
      assert.match(sql, /WHERE status = 'pending'/u)
      assert.doesNotMatch(sql, /SELECT\s+\*/iu)
      return {
        bind(...values) {
          calls.bind += 1
          calls.values = values
          return {
            async all() {
              calls.all += 1
              if (readError) throw readError
              return { results }
            },
          }
        },
      }
    },
    async batch() { calls.mutations += 1; throw new Error('D1 mutation is forbidden.') },
    async exec() { calls.mutations += 1; throw new Error('D1 mutation is forbidden.') },
  }
}

function environment(db = database()) {
  return {
    GALLERY_DB: db,
    GALLERY_ACCESS_TEAM_DOMAIN: ISSUER,
    GALLERY_ACCESS_AUD: AUDIENCE,
    GALLERY_ACCESS_ADMIN_EMAILS: EMAIL,
  }
}

async function token(overrides = {}) {
  const payload = { email: overrides.email ?? EMAIL, type: 'app' }
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
    .setIssuer(ISSUER)
    .setAudience(overrides.audience ?? AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(overrides.expiration ?? '5m')
    .sign(overrides.privateKey ?? privateKey)
}

async function request(options = {}) {
  const headers = new Headers()
  if (options.jwt !== null) headers.set('Cf-Access-Jwt-Assertion', options.jwt ?? await token())
  return new Request(`https://gallery-preview.example.test${options.path ?? '/api/admin/gallery/photos'}`, {
    method: options.method ?? 'GET',
    headers,
  })
}

async function invoke(req, env) {
  return onRequest({ request: req, env })
}

test('valid Access JWT reads Preview D1 pending rows and returns only the safe projection', async () => {
  const db = database()
  const response = await invoke(await request(), environment(db))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(Object.keys(body.data.photos[0]), [
    'photoId', 'submissionId', 'status', 'takenDate', 'photographerName', 'stadium', 'description', 'createdAt',
  ])
  assert.equal(body.data.photos[0].status, 'pending')
  assert.equal(JSON.stringify(body).includes('object_key'), false)
  assert.equal(JSON.stringify(body).includes('upload_token'), false)
  assert.equal(db.calls.prepare, 1)
  assert.equal(db.calls.all, 1)
  assert.equal(db.calls.mutations, 0)
})

test('empty pending list returns an empty safe response without mutation', async () => {
  const db = database([])
  const response = await invoke(await request(), environment(db))
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).data, { photos: [], nextCursor: null })
  assert.equal(db.calls.mutations, 0)
})

test('missing, invalid, wrong-audience, non-allowlist, and expired JWTs perform zero D1 reads', async () => {
  const cases = [
    [null, 401],
    [await token({ privateKey: invalidPrivateKey }), 401],
    [await token({ audience: 'wrong-audience' }), 401],
    [await token({ email: 'outsider@example.test' }), 403],
    [await token({ expiration: Math.floor(Date.now() / 1000) - 60 }), 401],
  ]
  for (const [jwt, expectedStatus] of cases) {
    const db = database()
    const response = await invoke(await request({ jwt }), environment(db))
    assert.equal(response.status, expectedStatus)
    assert.equal(db.calls.prepare, 0)
    assert.equal(db.calls.mutations, 0)
  }
})

test('non-GET requests fail after Access verification and before D1 read', async () => {
  const db = database()
  const response = await invoke(await request({ method: 'POST' }), environment(db))
  assert.equal(response.status, 405)
  assert.equal(db.calls.prepare, 0)
  assert.equal(db.calls.mutations, 0)
})

test('missing Preview D1 binding and D1 read exceptions fail closed with fixed safe 503', async () => {
  const missing = environment(null)
  const missingResponse = await invoke(await request(), missing)
  assert.equal(missingResponse.status, 503)
  assert.match(await missingResponse.text(), /INTERNAL_ERROR/u)

  const db = database([], new Error('private D1 failure'))
  const response = await invoke(await request(), environment(db))
  assert.equal(response.status, 503)
  const encoded = await response.text()
  assert.match(encoded, /INTERNAL_ERROR/u)
  assert.equal(encoded.includes('private D1 failure'), false)
  assert.equal(db.calls.mutations, 0)
})

test('route composition uses only Preview dependencies and registers only the approved path', async () => {
  const { readFile } = await import('node:fs/promises')
  const routeSource = await readFile(
    new URL('../gallery-preview/functions/api/admin/gallery/photos.ts', import.meta.url),
    'utf8',
  )
  const routes = JSON.parse(await readFile(
    new URL('../public/_routes.json', import.meta.url),
    'utf8',
  ))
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
  for (const forbidden of [
    'CF_ACCESS_', 'Production', 'GALLERY_BUCKET', 'GALLERY_IMAGE_PROCESSOR', '.put(', '.delete(', '.batch(', '.exec(',
  ]) {
    assert.equal(routeSource.includes(forbidden), false, forbidden)
  }
  assert.match(routeSource, /env\.GALLERY_DB/u)
})
