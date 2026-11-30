import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createGalleryCreateDraftRoute } from '../gallery-preview/functions/api/gallery/submissions.ts'
import { createGalleryRateLimitComposition } from '../gallery-preview/functions/_lib/galleryRateLimitComposition.ts'
import { authenticateGalleryAdmin } from '../gallery-preview/functions/_lib/galleryAdminAccess.ts'
import { galleryJsonError } from '../gallery-preview/functions/_lib/galleryHttp.ts'
import { isGalleryImageProcessingEnabled } from '../gallery-image-worker/src/env.ts'

const config = (path) => JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'))

test('release examples default OFF and declare no public worker route', () => {
  const pages = config('wrangler.pages.example.jsonc')
  const image = config('gallery-image-worker/wrangler.example.jsonc')
  const rate = config('gallery-rate-limit-worker/wrangler.example.jsonc')
  const cleanup = config('gallery-cleanup-worker/wrangler.example.jsonc')
  assert.equal(pages.vars.GALLERY_ANONYMOUS_UPLOAD_ENABLED, 'false')
  assert.equal(image.vars.GALLERY_IMAGE_PROCESSING_ENABLED, 'false')
  assert.equal(cleanup.vars.GALLERY_CLEANUP_ENABLED, 'false')
  assert.equal(cleanup.vars.GALLERY_CLEANUP_TARGET_ID, '')
  for (const worker of [image, rate, cleanup]) {
    assert.equal(worker.workers_dev, false)
    assert.equal(worker.preview_urls, false)
    assert.equal(worker.route, undefined)
    assert.equal(worker.routes, undefined)
  }
  assert.equal(isGalleryImageProcessingEnabled({ GALLERY_IMAGE_PROCESSING_ENABLED: 'true', GALLERY_IMAGE_ENVIRONMENT: 'production' }), false)
})

test('OFF upload gate and missing Access or HMAC settings cannot reach remote bindings', async () => {
  const unexpected = () => assert.fail('binding must not run')
  const disabled = createGalleryCreateDraftRoute({ createService: unexpected, createRateLimit: unexpected, fetcher: unexpected })
  const response = await disabled({ request: new Request('https://gallery.example.test/api/gallery/submissions', { method: 'POST' }), env: {} })
  assert.equal(response.status, 503)
  assert.equal((await response.json()).error.code, 'GALLERY_UPLOAD_DISABLED')

  const admin = await authenticateGalleryAdmin(new Request('https://gallery.example.test/api/admin/gallery/photos'), {
    GALLERY_ENVIRONMENT: 'preview-test',
  })
  assert.equal(admin.ok, false)
  assert.equal(admin.response.status, 503)

  const rate = createGalleryRateLimitComposition({
    GALLERY_ENVIRONMENT: 'production', GALLERY_RATE_LIMITER: { getByName: unexpected },
  }, { timeoutMs: 50 })
  const result = await rate.reserveCreateDraft({ trustedCloudflareIpHeader: '192.0.2.1', idempotencyKey: 'fixture' })
  assert.deepEqual(result, { protocolVersion: '1', status: 'DB_FAILURE', code: 'RATE_LIMIT_UNAVAILABLE' })
})

test('public error mapping contains only a fixed generic message when given internal data', async () => {
  const response = galleryJsonError('private database exception', { status: 503 })
  assert.equal(response.status, 503)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), {
    error: { code: 'INTERNAL_ERROR', message: 'The request could not be completed.' },
  })
})

test('enabled submission with no Turnstile secret returns a generic 503 before rate reservation or write', async () => {
  const calls = { fetch: 0, reserve: 0, draft: 0 }
  const handler = createGalleryCreateDraftRoute({
    fetcher() { calls.fetch++; throw Error('unexpected fetch') },
    createRateLimit: () => ({ reserveCreateDraft() { calls.reserve++; throw Error('unexpected reservation') } }),
    createService: () => ({ createFanDraft() { calls.draft++; throw Error('unexpected write') } }),
  })
  const response = await handler({
    request: new Request('https://gallery.example.test/api/gallery/submissions', {
      method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.1' },
      body: JSON.stringify({ source: 'fan', photoCount: 1, turnstileToken: 'synthetic-fixture-value' }),
    }),
    env: { GALLERY_ENVIRONMENT: 'production', GALLERY_ANONYMOUS_UPLOAD_ENABLED: 'true', TURNSTILE_EXPECTED_HOSTNAMES: 'gallery.example.test' },
  })
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), {
    error: { code: 'TURNSTILE_UNAVAILABLE', message: 'The human verification service is unavailable.' },
  })
  assert.deepEqual(calls, { fetch: 0, reserve: 0, draft: 0 })
})
