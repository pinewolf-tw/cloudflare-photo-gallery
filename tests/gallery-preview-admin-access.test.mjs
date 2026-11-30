import assert from 'node:assert/strict'
import test from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

import { authenticateGalleryAdmin } from '../gallery-preview/functions/_lib/galleryAdminAccess.ts'
import { diagnosticsAreEnabled } from '../gallery-preview/functions/_lib/access.ts'

const ISSUER = 'https://gallery-admin-test.cloudflareaccess.com'
const AUDIENCE = 'gallery-admin-preview-audience'
const ADMIN_EMAIL = 'gallery-admin@example.test'
const { publicKey, privateKey } = await generateKeyPair('RS256')
const { privateKey: otherPrivateKey } = await generateKeyPair('RS256')
const { privateKey: ecPrivateKey } = await generateKeyPair('ES256')
const jwk = await exportJWK(publicKey)
jwk.kid = 'gallery-admin-test-key'
jwk.alg = 'RS256'

const originalFetch = globalThis.fetch
const unexpectedJwksUrls = []
globalThis.fetch = async (input, init) => {
  const url = String(input)
  if (url === `${ISSUER}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] })
  if (url.includes('jwks-unavailable.cloudflareaccess.com')) throw new Error('private JWKS detail')
  if (url.includes('attacker.example')) {
    unexpectedJwksUrls.push(url)
    throw new Error('untrusted JWKS URL used')
  }
  return originalFetch(input, init)
}
test.after(() => { globalThis.fetch = originalFetch })

test('valid RS256 Access JWT returns only a normalized allowlisted email', async () => {
  const result = await authenticateGalleryAdmin(request(await token({ email: '  GALLERY-ADMIN@EXAMPLE.TEST  ' })), env())
  assert.deepEqual(result, { ok: true, identity: { email: ADMIN_EMAIL } })
  assert.deepEqual(Object.keys(result.identity), ['email'])
})

test('dot-atom email normalization accepts valid segments and rejects empty segments', async () => {
  for (const email of ['admin@example.test', 'first.last@example.test', '  GALLERY-ADMIN@EXAMPLE.TEST  ']) {
    const environment = env({ GALLERY_ACCESS_ADMIN_EMAILS: email.trim().toUpperCase() })
    const result = await authenticateGalleryAdmin(request(await token({ email })), environment)
    assert.equal(result.ok, true)
    assert.equal(result.identity.email, email.trim().toLowerCase())
  }
  for (const email of [
    '.admin@example.test',
    'admin.@example.test',
    'admin..name@example.test',
    `${'a'.repeat(65)}@example.test`,
  ]) {
    await rejects(await token({ email }), env({ GALLERY_ACCESS_ADMIN_EMAILS: email }), 503, 'ACCESS_NOT_CONFIGURED')
  }
  await rejects(await token({ email: 'other@example.test' }), env(), 403, 'FORBIDDEN')
})

test('exp is required and expired JWTs fail closed', async () => {
  for (const jwt of [
    await token({ omitExpiration: true }),
    await token({ expirationTime: '1 second ago' }),
  ]) {
    await rejects(jwt, env(), 401, 'ACCESS_TOKEN_INVALID')
  }
})

test('non-numeric exp and non-RS256 algorithms fail closed', async () => {
  await rejects(await token({ expirationClaim: 'not-a-number' }), env(), 401, 'ACCESS_TOKEN_INVALID')
  await rejects(unsignedToken(), env(), 401, 'ACCESS_TOKEN_INVALID')
  await rejects(await token({ algorithm: 'ES256', signingKey: ecPrivateKey }), env(), 401, 'ACCESS_TOKEN_INVALID')
})

test('future nbf, wrong issuer, and wrong audience fail closed', async () => {
  await rejects(await token({ notBefore: '5 minutes from now' }), env(), 401, 'ACCESS_TOKEN_INVALID')
  await rejects(await token({ issuer: 'https://wrong.cloudflareaccess.com' }), env(), 401, 'ACCESS_TOKEN_INVALID')
  await rejects(await token({ audience: 'wrong-audience' }), env(), 401, 'ACCESS_TOKEN_INVALID')
})

test('audience must be exactly one configured Preview audience', async () => {
  assert.equal((await authenticateGalleryAdmin(request(await token({ audience: AUDIENCE })), env())).ok, true)
  assert.equal((await authenticateGalleryAdmin(request(await token({ audience: [AUDIENCE] })), env())).ok, true)
  for (const audience of [
    undefined,
    '',
    [],
    [AUDIENCE, 'extra-audience'],
    [AUDIENCE, AUDIENCE],
    ['wrong-audience'],
  ]) {
    await rejects(await token({ audience, omitAudience: audience === undefined }), env(), 401, 'ACCESS_TOKEN_INVALID')
  }
  await rejects(await token({ audienceClaim: [AUDIENCE, 123] }), env(), 401, 'ACCESS_TOKEN_INVALID')
})

test('jku and x5u headers cannot redirect the configured Preview JWKS lookup', async () => {
  unexpectedJwksUrls.length = 0
  for (const protectedHeader of [
    { jku: 'https://attacker.example/jwks.json' },
    { x5u: 'https://attacker.example/cert.pem' },
  ]) {
    const result = await authenticateGalleryAdmin(request(await token({ protectedHeader })), env())
    assert.equal(result.ok, true)
  }
  assert.deepEqual(unexpectedJwksUrls, [])
})

test('wrong JWT type and malformed email never produce an identity', async () => {
  for (const payload of [
    { type: 'org' },
    { email: '' },
    { email: 'not-an-email' },
    { email: 'admin@example.test\nspoof@example.test' },
  ]) {
    await rejects(await token(payload), env(), 401, 'ACCESS_TOKEN_INVALID')
  }
})

test('a valid but non-allowlisted email is forbidden', async () => {
  await rejects(await token({ email: 'other@example.test' }), env(), 403, 'FORBIDDEN')
})

test('missing, empty, and duplicate Access headers are unauthenticated', async () => {
  await rejects(null, env(), 401, 'UNAUTHENTICATED')
  await rejects('', env(), 401, 'UNAUTHENTICATED')
  const headers = new Headers({ 'Cf-Access-Jwt-Assertion': await token() })
  headers.append('Cf-Access-Jwt-Assertion', await token())
  const result = await authenticateGalleryAdmin(new Request('https://gallery-preview.example.test/admin', { headers }), env())
  assert.equal(result.ok, false)
  assert.equal(result.response.status, 401)
})

test('invalid signature and unavailable JWKS fail closed without leaking details', async () => {
  await rejects(await token({ signingKey: otherPrivateKey }), env(), 401, 'ACCESS_TOKEN_INVALID')
  const unavailable = env({ GALLERY_ACCESS_TEAM_DOMAIN: 'https://jwks-unavailable.cloudflareaccess.com' })
  const result = await authenticateGalleryAdmin(request(await token({ issuer: unavailable.GALLERY_ACCESS_TEAM_DOMAIN })), unavailable)
  assert.equal(result.ok, false)
  assert.equal(result.response.status, 401)
  const encoded = await result.response.text()
  assert.equal(encoded.includes('private JWKS detail'), false)
  assert.equal(encoded.includes('jwks-unavailable'), false)
})

test('missing or invalid Preview settings fail closed before JWKS access', async () => {
  for (const overrides of [
    { GALLERY_ACCESS_TEAM_DOMAIN: undefined },
    { GALLERY_ACCESS_TEAM_DOMAIN: 'http://gallery-admin-test.cloudflareaccess.com' },
    { GALLERY_ACCESS_AUD: undefined },
    { GALLERY_ACCESS_AUD: '   ' },
    { GALLERY_ACCESS_ADMIN_EMAILS: undefined },
    { GALLERY_ACCESS_ADMIN_EMAILS: 'not-an-email' },
  ]) {
    await rejects(await token(), env(overrides), 503, 'ACCESS_NOT_CONFIGURED')
  }
})

test('Production Access settings cannot substitute for Preview settings', async () => {
  const productionOnly = {
    CF_ACCESS_TEAM_DOMAIN: ISSUER,
    CF_ACCESS_AUD: AUDIENCE,
    CF_ACCESS_ADMIN_EMAILS: ADMIN_EMAIL,
  }
  const result = await authenticateGalleryAdmin(request(await token()), productionOnly)
  assert.equal(result.ok, false)
  assert.equal(result.response.status, 503)
  assert.equal((await result.response.json()).error.code, 'ACCESS_NOT_CONFIGURED')
})

test('Diagnostics gate remains independent from Gallery Admin authentication', async () => {
  const disabledDiagnostics = env({ GALLERY_DIAGNOSTICS_ENABLED: 'false' })
  assert.equal(diagnosticsAreEnabled(disabledDiagnostics), false)
  assert.equal((await authenticateGalleryAdmin(request(await token()), disabledDiagnostics)).ok, true)
  assert.equal(diagnosticsAreEnabled(env({ GALLERY_DIAGNOSTICS_ENABLED: 'true', GALLERY_ENVIRONMENT: 'production' })), false)
})

test('failure responses are fixed, non-cacheable, and never expose JWT or settings', async () => {
  const jwt = await token({ audience: 'private-audience-value' })
  const result = await authenticateGalleryAdmin(request(jwt), env())
  assert.equal(result.ok, false)
  const encoded = await result.response.text()
  for (const forbidden of [jwt, ISSUER, AUDIENCE, ADMIN_EMAIL, 'private-audience-value']) {
    assert.equal(encoded.includes(forbidden), false)
  }
  assert.equal(result.response.headers.get('cache-control'), 'no-store')
  assert.equal(result.response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(result.response.headers.get('referrer-policy'), 'no-referrer')
})

test('module does not register a route or depend on D1, R2, GalleryService, or the Runtime Gate', async () => {
  const source = await import('node:fs/promises').then(({ readFile }) => readFile(
    new URL('../gallery-preview/functions/_lib/galleryAdminAccess.ts', import.meta.url), 'utf8',
  ))
  for (const forbidden of [
    'onRequest', 'GalleryService', 'GALLERY_DB', 'GALLERY_BUCKET',
    'LOCAL_TEST_ONLY_NOT_APPROVED_FOR_DEPLOYMENT', '.prepare(', '.batch(', '.put(', '.delete(',
  ]) assert.equal(source.includes(forbidden), false, forbidden)
})

async function token(options = {}) {
  const payload = {
    email: options.email ?? ADMIN_EMAIL,
    type: options.type ?? 'app',
    ...options,
  }
  for (const key of ['issuer', 'audience', 'audienceClaim', 'omitAudience', 'expirationTime', 'expirationClaim', 'omitExpiration', 'notBefore', 'signingKey', 'algorithm', 'protectedHeader']) delete payload[key]
  if (Object.hasOwn(options, 'audienceClaim')) payload.aud = options.audienceClaim
  if (Object.hasOwn(options, 'expirationClaim')) payload.exp = options.expirationClaim
  const algorithm = options.algorithm ?? 'RS256'
  let builder = new SignJWT(payload)
    .setProtectedHeader({ alg: algorithm, kid: jwk.kid, ...options.protectedHeader })
    .setIssuer(options.issuer ?? ISSUER)
    .setIssuedAt()
  if (!options.omitAudience && !Object.hasOwn(options, 'audienceClaim')) builder = builder.setAudience(Object.hasOwn(options, 'audience') ? options.audience : AUDIENCE)
  if (!options.omitExpiration && !Object.hasOwn(options, 'expirationClaim')) builder = builder.setExpirationTime(options.expirationTime ?? '5m')
  if (options.notBefore) builder = builder.setNotBefore(options.notBefore)
  return builder.sign(options.signingKey ?? privateKey)
}

function unsignedToken() {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'none' })}.${encode({
    iss: ISSUER,
    aud: AUDIENCE,
    exp: Math.floor(Date.now() / 1000) + 300,
    email: ADMIN_EMAIL,
    type: 'app',
  })}.`
}

function env(overrides = {}) {
  return {
    GALLERY_ACCESS_TEAM_DOMAIN: ISSUER,
    GALLERY_ACCESS_AUD: AUDIENCE,
    GALLERY_ACCESS_ADMIN_EMAILS: ` ${ADMIN_EMAIL.toUpperCase()} `,
    GALLERY_DIAGNOSTICS_ENABLED: 'false',
    GALLERY_ENVIRONMENT: 'preview-test',
    ...overrides,
  }
}

function request(jwt) {
  const headers = new Headers()
  if (jwt !== null) headers.set('Cf-Access-Jwt-Assertion', jwt)
  return new Request('https://gallery-preview.example.test/admin', { headers })
}

async function rejects(jwt, environment, status, code) {
  const result = await authenticateGalleryAdmin(request(jwt), environment)
  assert.equal(result.ok, false)
  assert.equal(result.response.status, status)
  assert.deepEqual(await result.response.json(), { error: { code } })
  assert.equal(Object.hasOwn(result, 'identity'), false)
}
