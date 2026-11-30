import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

import { createGalleryAdminPreviewGenerationHandler } from '../gallery-preview/functions/_lib/galleryAdminPreviewGenerationHandler.ts'
import { GalleryImageWorkerClientError } from '../gallery-preview/functions/_lib/galleryImageWorkerClient.ts'
import { onRequest } from '../gallery-preview/functions/api/admin/gallery/photos/[photoId]/preview/generate.ts'

const ISSUER = 'https://preview-generation-test.cloudflareaccess.com'
const AUDIENCE = 'preview-generation-audience'
const EMAIL = 'admin@example.test'
const PHOTO_ID = 'photo_00000000-0000-4000-8000-000000000001'
const { publicKey, privateKey } = await generateKeyPair('RS256')
const { privateKey: invalidPrivateKey } = await generateKeyPair('RS256')
const jwk = await exportJWK(publicKey)
jwk.kid = 'preview-generation-key'
jwk.alg = 'RS256'

const originalFetch = globalThis.fetch
globalThis.fetch = async (input, init) => String(input) === `${ISSUER}/cdn-cgi/access/certs`
  ? Response.json({ keys: [jwk] })
  : originalFetch(input, init)
test.after(() => { globalThis.fetch = originalFetch })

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
    .setExpirationTime('5m')
    .sign(overrides.privateKey ?? privateKey)
}

async function request(options = {}) {
  const headers = new Headers(options.headers)
  if (options.jwt !== null) headers.set('Cf-Access-Jwt-Assertion', options.jwt ?? await token())
  const init = { method: options.method ?? 'POST', headers }
  if (Object.hasOwn(options, 'body')) {
    init.body = options.body
    if (options.body instanceof ReadableStream) init.duplex = 'half'
  }
  return new Request(
    `https://gallery-preview.example.test${options.path ?? `/api/admin/gallery/photos/${PHOTO_ID}/preview/generate`}`,
    init,
  )
}

function result(outcome) {
  return Object.freeze({ outcome, safeRetry: 'FORBIDDEN', cleanupAllowed: false })
}

function fixture(outcome = 'READY_CONFIRMED', processError = null) {
  const calls = { factories: 0, processes: 0, photoIds: [] }
  const handler = createGalleryAdminPreviewGenerationHandler({
    environment: environment(),
    createGenerationService() {
      calls.factories += 1
      return {
        async processPendingPhoto(photoId) {
          calls.processes += 1
          calls.photoIds.push(photoId)
          if (processError) throw processError
          return typeof outcome === 'string' ? result(outcome) : outcome
        },
      }
    },
  })
  return { handler, calls }
}

test('valid Access and exact empty POST invoke one photo workflow and return fixed ready response', async () => {
  const { handler, calls } = fixture()
  const response = await handler(await request())
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { data: { status: 'ready' } })
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(calls, { factories: 1, processes: 1, photoIds: [PHOTO_ID] })
})

test('a proven-empty non-null stream preserves the bodyless generation contract', async () => {
  const { handler, calls } = fixture()
  const body = new ReadableStream({ start(controller) { controller.close() } })
  const input = await request({ body })
  assert.notEqual(input.body, null)
  assert.equal((await handler(input)).status, 200)
  assert.deepEqual(calls, { factories: 1, processes: 1, photoIds: [PHOTO_ID] })
})

test('nonempty bodies and invalid body metadata reject before the Preview workflow', async () => {
  const inputs = [
    await request({ body: new ReadableStream({ start(controller) { controller.enqueue(Uint8Array.of(1)); controller.close() } }) }),
    await request({ body: '{}' }),
    await request({ headers: { 'content-type': 'application/json' } }),
    await request({ headers: { 'content-length': '1' } }),
    await request({ headers: { 'content-length': '00' } }),
    await request({ headers: { 'content-length': '-1' } }),
  ]
  const { handler, calls } = fixture()
  for (const input of inputs) {
    const response = await handler(input)
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, 'INVALID_REQUEST')
  }
  assert.deepEqual(calls, { factories: 0, processes: 0, photoIds: [] })
})

test('stream read failure and timeout reject before the Preview workflow', async () => {
  const failed = new ReadableStream({ pull(controller) { controller.error(new Error('private body read failure')) } })
  const stalled = new ReadableStream({ pull() {} })
  const { handler, calls } = fixture()
  for (const body of [failed, stalled]) {
    const response = await handler(await request({ body }))
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, 'INVALID_REQUEST')
  }
  assert.deepEqual(calls, { factories: 0, processes: 0, photoIds: [] })
})

test('Access failures perform zero factories and workflow calls', async () => {
  const cases = [
    [null, 401],
    [await token({ privateKey: invalidPrivateKey }), 401],
    [await token({ email: 'outsider@example.test' }), 403],
  ]
  for (const [jwt, status] of cases) {
    const { handler, calls } = fixture()
    const response = await handler(await request({ jwt }))
    assert.equal(response.status, status)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(calls, { factories: 0, processes: 0, photoIds: [] })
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

test('method, exact path, identity, query, trailing segment, and body reject before factory', async () => {
  const inputs = [
    await request({ method: 'GET' }),
    await request({ path: '/api/admin/gallery/photos/photo_invalid/preview/generate' }),
    await request({ path: `/api/admin/gallery/photos/${PHOTO_ID}/preview/generate/` }),
    await request({ path: `/api/admin/gallery/photos/${PHOTO_ID}/preview/generate/extra` }),
    await request({ path: `/api/admin/gallery/photos/${PHOTO_ID}/preview/generate?version=2` }),
    await request({ body: '{}' }),
  ]
  const { handler, calls } = fixture()
  for (const input of inputs) {
    const response = await handler(input)
    assert.ok(response.status === 400 || response.status === 405)
  }
  assert.deepEqual(calls, { factories: 0, processes: 0, photoIds: [] })
})

test('confirmed state conflicts never report ready and never retry', async () => {
  for (const outcome of ['STATE_CHANGED', 'INITIALIZE_NOT_CONFIRMED', 'CLAIM_NOT_CONFIRMED']) {
    const { handler, calls } = fixture(outcome)
    const response = await handler(await request())
    assert.equal(response.status, 409)
    assert.equal((await response.text()).includes('ready'), false)
    assert.equal(calls.processes, 1)
  }
})

test('an existing PROCESSING attempt returns its own authenticated conflict code', async () => {
  const { handler, calls } = fixture('PREVIEW_PROCESSING')
  const response = await handler(await request())
  assert.equal(response.status, 409)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal((await response.json()).error.code, 'PREVIEW_PROCESSING')
  assert.equal(calls.processes, 1)
})

test('ambiguous, integrity, Worker-disabled, and unexpected failures return fixed 503 once', async () => {
  for (const setup of [
    { outcome: 'OUTCOME_UNKNOWN' },
    { outcome: 'DATA_INTEGRITY_FAILURE' },
    { error: new Error('PROCESSING_DISABLED object-key-secret') },
  ]) {
    const { handler, calls } = fixture(setup.outcome, setup.error)
    const response = await handler(await request())
    assert.equal(response.status, 503)
    const text = await response.text()
    assert.match(text, /INTERNAL_ERROR/u)
    assert.equal(text.includes('PROCESSING_DISABLED'), false)
    assert.equal(text.includes('object-key-secret'), false)
    assert.equal(calls.processes, 1)
  }
})

test('Preview-only handler diagnostics classify authentication, composition, and workflow boundaries safely', async () => {
  const cases = [
    {
      category: 'AUTHENTICATION_EXCEPTION',
      stage: null,
      dependencies: {
        authenticate: async () => { throw new Error('PRIVATE_JWT_COOKIE_EMAIL') },
        createGenerationService: () => { throw new Error('must not construct') },
      },
    },
    {
      category: 'COMPOSITION_ROOT_FAILURE',
      stage: 'v1.composition-root-failure',
      dependencies: {
        createGenerationService: () => { throw new Error('PRIVATE_BINDING_OBJECT_KEY') },
      },
    },
    {
      category: 'WORKFLOW_EXCEPTION',
      stage: 'v1.authorized-failure-unclassified',
      dependencies: {
        createGenerationService: () => ({
          async processPendingPhoto() { throw new Error('PRIVATE_SQL_ORIGINAL_IMAGE') },
        }),
      },
    },
    {
      category: 'WORKFLOW_RESULT_INVALID',
      stage: 'v1.authorized-failure-unclassified',
      dependencies: {
        createGenerationService: () => ({ async processPendingPhoto() { return { private: 'PRIVATE' } } }),
      },
    },
  ]

  for (const entry of cases) {
    const diagnostics = []
    const handler = createGalleryAdminPreviewGenerationHandler({
      environment: {
        ...environment(),
        GALLERY_ENVIRONMENT: 'preview-test',
        GALLERY_DIAGNOSTICS_ENABLED: 'true',
      },
      writeDiagnostic: (record) => diagnostics.push(record),
      ...entry.dependencies,
    })
    const response = await handler(await request())
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), {
      error: { code: 'INTERNAL_ERROR', message: 'The request could not be completed.' },
    })
    assert.deepEqual(diagnostics, [{
      event: 'GALLERY_ADMIN_PREVIEW_GENERATE_DIAGNOSTIC',
      category: entry.category,
    }])
    assert.equal(response.headers.get('x-gallery-preview-diagnostic-stage'), entry.stage)
    const encoded = JSON.stringify(diagnostics)
    for (const forbidden of ['PRIVATE', 'JWT', 'COOKIE', 'EMAIL', 'BINDING', 'OBJECT_KEY', 'SQL', 'ORIGINAL_IMAGE']) {
      assert.equal(encoded.includes(forbidden), false)
    }
  }
})

test('Preview Generate diagnostics require both exact gates and never alter fail-closed results', async () => {
  for (const envPatch of [
    {},
    { GALLERY_DIAGNOSTICS_ENABLED: 'true' },
    { GALLERY_ENVIRONMENT: 'preview-test' },
    { GALLERY_ENVIRONMENT: 'production', GALLERY_DIAGNOSTICS_ENABLED: 'true' },
  ]) {
    const diagnostics = []
    const handler = createGalleryAdminPreviewGenerationHandler({
      environment: { ...environment(), ...envPatch },
      createGenerationService: () => { throw new Error('PRIVATE') },
      writeDiagnostic: (record) => diagnostics.push(record),
    })
    const response = await handler(await request())
    assert.equal(response.status, 503)
    assert.equal((await response.json()).error.code, 'INTERNAL_ERROR')
    assert.equal(response.headers.get('x-gallery-preview-diagnostic-stage'), null)
    assert.deepEqual(diagnostics, [])
  }

  const handler = createGalleryAdminPreviewGenerationHandler({
    environment: {
      ...environment(), GALLERY_ENVIRONMENT: 'preview-test', GALLERY_DIAGNOSTICS_ENABLED: 'true',
    },
    createGenerationService: () => { throw new Error('PRIVATE') },
    writeDiagnostic: () => { throw new Error('logger unavailable') },
  })
  const response = await handler(await request())
  assert.equal(response.status, 503)
  assert.equal((await response.json()).error.code, 'INTERNAL_ERROR')
  assert.equal(response.headers.get('x-gallery-preview-diagnostic-stage'), 'v1.composition-root-failure')
})

test('unauthenticated and unauthorized requests emit no Preview Generate diagnostics', async () => {
  for (const jwt of [null, await token({ email: 'outsider@example.test' })]) {
    const diagnostics = []
    const handler = createGalleryAdminPreviewGenerationHandler({
      environment: {
        ...environment(), GALLERY_ENVIRONMENT: 'preview-test', GALLERY_DIAGNOSTICS_ENABLED: 'true',
      },
      createGenerationService: () => { throw new Error('must not construct') },
      writeDiagnostic: (record) => diagnostics.push(record),
    })
    const response = await handler(await request({ jwt }))
    assert.ok(response.status === 401 || response.status === 403)
    assert.equal(response.headers.get('x-gallery-preview-diagnostic-stage'), null)
    assert.deepEqual(diagnostics, [])
  }
})

test('Access misconfiguration and diagnostic decorator failure expose no stage', async () => {
  const misconfigured = createGalleryAdminPreviewGenerationHandler({
    environment: environment({ GALLERY_ACCESS_AUD: undefined, GALLERY_ENVIRONMENT: 'preview-test', GALLERY_DIAGNOSTICS_ENABLED: 'true' }),
    createGenerationService: () => { throw new Error('must not construct') },
  })
  const accessResponse = await misconfigured(await request())
  assert.equal(accessResponse.status, 503)
  assert.equal((await accessResponse.json()).error.code, 'ACCESS_NOT_CONFIGURED')
  assert.equal(accessResponse.headers.get('x-gallery-preview-diagnostic-stage'), null)

  const hostileEnvironment = environment({ GALLERY_DIAGNOSTICS_ENABLED: 'true' })
  Object.defineProperty(hostileEnvironment, 'GALLERY_ENVIRONMENT', {
    enumerable: true, get() { throw new Error('PRIVATE_ENVIRONMENT_VALUE') },
  })
  const contained = createGalleryAdminPreviewGenerationHandler({
    environment: hostileEnvironment,
    createGenerationService: () => { throw new Error('PRIVATE_COMPOSITION') },
  })
  const containedResponse = await contained(await request())
  assert.equal(containedResponse.status, 503)
  assert.equal(containedResponse.headers.get('x-gallery-preview-diagnostic-stage'), null)
  assert.deepEqual(await containedResponse.json(), {
    error: { code: 'INTERNAL_ERROR', message: 'The request could not be completed.' },
  })
})

test('authenticated 503 stage headers use only the fixed allowlist and preserve the response contract', async () => {
  const cases = [
    ['COMPOSITION_ROOT_FAILURE', 'v1.composition-root-failure'],
    ['PENDING_READ_FAILURE', 'v1.pending-read-failure'],
    ['PENDING_INTEGRITY_FAILURE', 'v1.pending-integrity-failure'],
    ['INITIALIZATION_SERVICE_EXCEPTION', 'v1.initialization-service-exception'],
    ['INITIALIZATION_EXECUTION_EXCEPTION', 'v1.initialization-execution-exception'],
    ['INITIALIZATION_METADATA_INVALID', 'v1.initialization-metadata-invalid'],
    ['INITIALIZATION_DISPATCH_UNKNOWN', 'v1.initialization-dispatch-unknown'],
    ['INITIALIZATION_RECONCILIATION_AMBIGUOUS', 'v1.initialization-reconciliation-ambiguous'],
    ['INITIALIZATION_INTEGRITY_FAILURE', 'v1.initialization-integrity-failure'],
    ['POST_CLAIM_READ_FAILURE', 'v1.post-claim-read-failure'],
    ['ORIGINAL_READ_FAILURE', 'v1.original-read-failure'],
    ['IMAGE_WORKER_UNAVAILABLE', 'v1.image-worker-unavailable'],
    ['IMAGE_WORKER_REJECTED', 'v1.image-worker-rejected'],
    ['IMAGE_PROCESSING_UNCONFIRMED', 'v1.image-processing-unconfirmed'],
    ['IMAGE_THUMBNAIL_VALIDATION_FAILED', 'v1.image-thumbnail-validation-failed'],
    ['PREVIEW_PUBLICATION_NOT_CONFIRMED', 'v1.preview-publication-not-confirmed'],
    ['PREVIEW_READY_NOT_CONFIRMED', 'v1.preview-ready-not-confirmed'],
  ]
  for (const [category, stage] of cases) {
    const handler = createGalleryAdminPreviewGenerationHandler({
      environment: environment({ GALLERY_ENVIRONMENT: 'preview-test', GALLERY_DIAGNOSTICS_ENABLED: 'true' }),
      createGenerationService: (reportDiagnostic) => ({
        async processPendingPhoto() {
          reportDiagnostic(category)
          return result('OUTCOME_UNKNOWN')
        },
      }),
      writeDiagnostic: () => {},
    })
    const response = await handler(await request())
    assert.equal(response.status, 503)
    assert.equal(response.headers.get('x-gallery-preview-diagnostic-stage'), stage)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(await response.text(), '{"error":{"code":"INTERNAL_ERROR","message":"The request could not be completed."}}')
  }
})

test('post-claim 409 diagnostics are opt-in and preserve the conflict response', async () => {
  for (const enabled of ['true', 'false']) {
    const handler = createGalleryAdminPreviewGenerationHandler({
      environment: environment({ GALLERY_ENVIRONMENT: 'preview-test', GALLERY_DIAGNOSTICS_ENABLED: enabled }),
      createGenerationService: (reportDiagnostic) => ({
        async processPendingPhoto() {
          reportDiagnostic?.('PREVIEW_PUBLICATION_NOT_CONFIRMED')
          return result('STATE_CHANGED')
        },
      }),
      writeDiagnostic: () => {},
    })
    const response = await handler(await request())
    assert.equal(response.status, 409)
    assert.equal(response.headers.get('x-gallery-preview-diagnostic-stage'),
      enabled === 'true' ? 'v1.preview-publication-not-confirmed' : null)
    assert.equal((await response.json()).error.code, 'INVALID_REQUEST')
  }
})

test('authenticated Preview diagnostics expose only allowlisted Worker response details', async () => {
  const cause = new GalleryImageWorkerClientError('DERIVATIVE_METADATA_PRESENT', 'private raw message')
  Object.assign(cause, { workerStatus: 200, derivative: 'thumbnail', metadata: 'ICC' })
  for (const enabled of ['true', 'false']) {
    const handler = createGalleryAdminPreviewGenerationHandler({
      environment: environment({ GALLERY_ENVIRONMENT: 'preview-test', GALLERY_DIAGNOSTICS_ENABLED: enabled }),
      createGenerationService: (reportDiagnostic) => ({
        async processPendingPhoto() {
          reportDiagnostic?.('IMAGE_PROCESSING_UNCONFIRMED', cause)
          return result('OUTCOME_UNKNOWN')
        },
      }),
      writeDiagnostic: () => {},
    })
    const response = await handler(await request())
    assert.equal(response.status, 503)
    assert.equal(response.headers.get('x-gallery-preview-diagnostic-detail'),
      enabled === 'true' ? 'worker-http=200;check=DERIVATIVE_METADATA_PRESENT;part=thumbnail;metadata=ICC' : null)
    assert.doesNotMatch(await response.text(), /private raw message/)
  }
})

test('request-local stage collection remains isolated across concurrent authenticated requests', async () => {
  const otherPhotoId = 'photo_00000000-0000-4000-8000-000000000002'
  const handler = createGalleryAdminPreviewGenerationHandler({
    environment: environment({ GALLERY_ENVIRONMENT: 'preview-test', GALLERY_DIAGNOSTICS_ENABLED: 'true' }),
    createGenerationService: (reportDiagnostic) => ({
      async processPendingPhoto(photoId) {
        if (photoId === PHOTO_ID) {
          await new Promise((resolve) => setTimeout(resolve, 10))
          reportDiagnostic('PENDING_READ_FAILURE')
        } else {
          reportDiagnostic('INITIALIZATION_DISPATCH_UNKNOWN')
        }
        return result('OUTCOME_UNKNOWN')
      },
    }),
    writeDiagnostic: () => {},
  })
  const [first, second] = await Promise.all([
    handler(await request()),
    handler(await request({ path: `/api/admin/gallery/photos/${otherPhotoId}/preview/generate` })),
  ])
  assert.equal(first.headers.get('x-gallery-preview-diagnostic-stage'), 'v1.pending-read-failure')
  assert.equal(second.headers.get('x-gallery-preview-diagnostic-stage'), 'v1.initialization-dispatch-unknown')
})

test('malformed workflow results fail closed and cannot claim ready', async () => {
  for (const malformed of [
    { outcome: 'READY_CONFIRMED', safeRetry: 'ALLOWED', cleanupAllowed: false },
    { outcome: 'READY_CONFIRMED', safeRetry: 'FORBIDDEN', cleanupAllowed: true },
    { outcome: 'READY_CONFIRMED', safeRetry: 'FORBIDDEN', cleanupAllowed: false, objectKey: 'secret' },
  ]) {
    const { handler } = fixture(malformed)
    assert.equal((await handler(await request())).status, 503)
  }
})

test('route composes only the existing Preview Composition Root and public workflow method', async () => {
  const routeSource = await readFile(new URL('../gallery-preview/functions/api/admin/gallery/photos/[photoId]/preview/generate.ts', import.meta.url), 'utf8')
  const handlerSource = await readFile(new URL('../gallery-preview/functions/_lib/galleryAdminPreviewGenerationHandler.ts', import.meta.url), 'utf8')
  assert.match(routeSource, /createGalleryAdminPreviewCompositionRoot/u)
  assert.match(handlerSource, /processPendingPhoto\(photoId\)/u)
  assert.match(handlerSource, /authenticateGalleryAdmin/u)
  assert.match(routeSource, /createGalleryAdminPreviewD1RuntimeExceptionReporter/u)
  assert.match(routeSource, /console\.error\(record\)/u)
  for (const forbidden of ['Audited', 'FailureAuthority', '.delete(', 'approvePhoto(', 'rejectPhoto(', 'hidePhoto(']) {
    assert.equal(`${routeSource}\n${handlerSource}`.includes(forbidden), false, forbidden)
  }
})

test('GET preview route remains read-only and never imports generation composition', async () => {
  const source = await readFile(new URL('../gallery-preview/functions/api/admin/gallery/photos/[photoId]/preview.ts', import.meta.url), 'utf8')
  assert.equal(source.includes('PreviewGeneration'), false)
  assert.equal(source.includes('CompositionRoot'), false)
  assert.equal(source.includes('GALLERY_IMAGE_PROCESSOR'), false)
})

test('exact Preview allowlist adds only the narrow generation path', async () => {
  const routes = JSON.parse(await readFile(new URL('../public/_routes.json', import.meta.url), 'utf8'))
  assert.deepEqual(routes.include.slice(-2), [
    '/api/admin/gallery/photos/*/preview',
    '/api/admin/gallery/photos/*/preview/generate',
  ])
  assert.equal(routes.include.includes('/api/admin/*'), false)
  assert.equal(routes.include.includes('/api/admin/gallery/*'), false)
})
