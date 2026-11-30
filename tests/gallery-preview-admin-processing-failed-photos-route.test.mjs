import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

import { onRequest } from '../gallery-preview/functions/api/admin/gallery/photos/processing-failed.ts'

const ISSUER = 'https://processing-failed-route-test.cloudflareaccess.com'
const AUDIENCE = 'processing-failed-route-audience'
const EMAIL = 'admin@example.test'
const PHOTO_ID = 'photo_00000000-0000-4000-8000-000000000001'
const { publicKey, privateKey } = await generateKeyPair('RS256')
const { privateKey: invalidPrivateKey } = await generateKeyPair('RS256')
const jwk = await exportJWK(publicKey); jwk.kid = 'processing-failed-route-key'; jwk.alg = 'RS256'
const originalFetch = globalThis.fetch
globalThis.fetch = async (input, init) => String(input) === `${ISSUER}/cdn-cgi/access/certs`
  ? Response.json({ keys: [jwk] }) : originalFetch(input, init)
test.after(() => { globalThis.fetch = originalFetch })

function row(overrides = {}) { return { id: PHOTO_ID, status: 'processing_failed', taken_date: '2026-10-20',
  photographer_name: 'Photographer', stadium: null, description: null,
  created_at: '2026-10-20T00:00:00.000Z', updated_at: '2026-10-21T00:00:00.000Z',
  processing_error_code: 'IMAGE_PROCESSING_FAILED', ...overrides } }
function database(results = [row()], readError = null) {
  const calls = { prepare: 0, bind: 0, all: 0, mutations: 0, sql: null, values: null }
  return { calls, prepare(sql) { calls.prepare += 1; calls.sql = sql; return { bind(...values) {
    calls.bind += 1; calls.values = values; return { async all() {
      calls.all += 1; if (readError) throw readError; return { results }
    } }
  } } }, async batch() { calls.mutations += 1; throw new Error('mutation forbidden') },
  async exec() { calls.mutations += 1; throw new Error('mutation forbidden') } }
}
function environment(db = database()) { return { GALLERY_DB: db, GALLERY_ACCESS_TEAM_DOMAIN: ISSUER,
  GALLERY_ACCESS_AUD: AUDIENCE, GALLERY_ACCESS_ADMIN_EMAILS: EMAIL } }
async function token(overrides = {}) { return new SignJWT({ email: overrides.email ?? EMAIL, type: 'app' })
  .setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).setIssuer(ISSUER)
  .setAudience(overrides.audience ?? AUDIENCE).setIssuedAt().setExpirationTime('5m')
  .sign(overrides.privateKey ?? privateKey) }
async function request(options = {}) { const headers = new Headers(); if (options.jwt !== null) headers.set('Cf-Access-Jwt-Assertion', options.jwt ?? await token(options))
  return new Request(`https://gallery-preview.example.test${options.path ?? '/api/admin/gallery/photos/processing-failed'}`, { method: options.method ?? 'GET', headers }) }

test('authorized route reads Preview D1 once and returns only safe processing_failed metadata', async () => {
  const db = database(); const response = await onRequest({ request: await request(), env: environment(db) })
  assert.equal(response.status, 200)
  assert.deepEqual(Object.keys((await response.json()).data.photos[0]), [
    'photoId', 'status', 'takenDate', 'photographerName', 'stadium', 'description',
    'createdAt', 'updatedAt', 'processingErrorCode',
  ])
  assert.match(db.calls.sql, /WHERE status = 'processing_failed'/u)
  assert.match(db.calls.sql, /ORDER BY created_at ASC, id ASC/u)
  assert.deepEqual(db.calls.values, [null, null, null, null, 21])
  assert.equal(db.calls.mutations, 0)
})

test('missing, invalid, and non-allowlisted Access identities perform zero D1 reads', async () => {
  for (const options of [{ jwt: null }, { privateKey: invalidPrivateKey }, { email: 'outsider@example.test' }]) {
    const db = database(); const response = await onRequest({ request: await request(options), env: environment(db) })
    assert.ok([401, 403].includes(response.status)); assert.equal(db.calls.prepare, 0); assert.equal(db.calls.mutations, 0)
  }
  let bindingReads = 0
  const protectedEnvironment = environment(null)
  Object.defineProperty(protectedEnvironment, 'GALLERY_DB', {
    get() { bindingReads += 1; throw new Error('D1 getter must not run before Access') },
  })
  const response = await onRequest({ request: await request({ jwt: null }), env: protectedEnvironment })
  assert.equal(response.status, 401); assert.equal(bindingReads, 0)
})

test('empty list and D1 errors are safely mapped without fallback or leakage', async () => {
  const empty = await onRequest({ request: await request(), env: environment(database([])) })
  assert.deepEqual((await empty.json()).data, { photos: [], nextCursor: null })
  const db = database([], new Error('private D1 failure'))
  const failed = await onRequest({ request: await request(), env: environment(db) })
  assert.equal(failed.status, 503); assert.equal((await failed.text()).includes('private D1 failure'), false)
})

test('GET remains read-only and never invokes preview generation or retry processing', async () => {
  const db = database(); await onRequest({ request: await request(), env: environment(db) })
  assert.equal(db.calls.mutations, 0)
  const routeSource = await readFile(new URL('../gallery-preview/functions/api/admin/gallery/photos/processing-failed.ts', import.meta.url), 'utf8')
  for (const forbidden of ['processPendingPhoto', 'retryProcessing', 'GALLERY_BUCKET', 'GALLERY_IMAGE_PROCESSOR', '.put(', '.delete(', '.batch(', '.exec(', 'Mock']) {
    assert.equal(routeSource.includes(forbidden), false, forbidden)
  }
})

test('route is exact, Preview-only, and registered without a broad admin wildcard', async () => {
  const routeSource = await readFile(new URL('../gallery-preview/functions/api/admin/gallery/photos/processing-failed.ts', import.meta.url), 'utf8')
  const routes = JSON.parse(await readFile(new URL('../public/_routes.json', import.meta.url), 'utf8'))
  assert.equal(routes.include.filter((value) => value === '/api/admin/gallery/photos/processing-failed').length, 1)
  assert.equal(routes.include.includes('/api/admin/*'), false)
  assert.match(routeSource, /env\.GALLERY_DB/u)
  assert.equal(routeSource.includes('Production'), false)
})
