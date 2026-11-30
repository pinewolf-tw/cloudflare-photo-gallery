import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import { createGalleryAdminPreviewCompositionRoot } from '../gallery-preview/functions/_lib/galleryAdminPreviewCompositionRoot.ts'

const SUBMISSION_ID = 'submission_123e4567-e89b-42d3-a456-426614174000'
const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174002'
const OBJECT_ID = 'object_123e4567-e89b-42d3-a456-426614174003'
const CREATED_AT = '2026-10-26T00:00:00.000Z'
const CLAIMED_AT = '2026-10-26T00:01:00.000Z'
const COMPLETED_AT = '2026-10-26T00:02:00.000Z'
const ORIGINAL_KEY = `originals/${SUBMISSION_ID}/${PHOTO_ID}/${OBJECT_ID}`
const DERIVATIVE_KEY = `admin-preview/${PHOTO_ID}/v2/${ATTEMPT_ID}/preview.webp`
const ORIGINAL = webpLossless(600, 800)
const THUMBNAIL = webpLossless(360, 480)
const DISPLAY = webpLossless(600, 800)
const ORIGINAL_SHA = sha256(ORIGINAL)
const THUMBNAIL_SHA = sha256(THUMBNAIL)
const migrations = await Promise.all([
  '0001_gallery.sql', '0003_gallery_admin_preview_derivatives.sql',
  '0004_gallery_admin_preview_claimed_source.sql',
].map((name) => readFile(new URL(`../migrations/gallery/${name}`, import.meta.url), 'utf8')))

function dependencies() {
  const calls = { d1: 0, get: 0, put: 0, worker: 0, now: 0, requestId: 0, attemptId: 0 }
  const database = {
    prepare() { calls.d1++; throw new Error('D1 must not run') },
  }
  const previewBucket = {
    get() { calls.get++; throw new Error('R2 GET must not run') },
    put() { calls.put++; throw new Error('R2 PUT must not run') },
  }
  const imageWorkerFetcher = {
    fetch() { calls.worker++; throw new Error('Worker must not run') },
  }
  const now = () => { calls.now++; throw new Error('Clock must not run') }
  const nextRequestId = () => { calls.requestId++; throw new Error('ID generator must not run') }
  const createAttemptId = () => { calls.attemptId++; throw new Error('Attempt generator must not run') }
  return {
    calls,
    value: { database, previewBucket, imageWorkerFetcher, now, nextRequestId, createAttemptId },
  }
}

test('closed root assembles the exact same-instance Processor Publisher and READY chain', async () => {
  const source = await readFile(new URL(
    '../gallery-preview/functions/_lib/galleryAdminPreviewCompositionRoot.ts',
    import.meta.url,
  ), 'utf8')
  assert.match(source, /const processor = createGalleryAdminPreviewSealedProcessor\(\{/u)
  assert.match(source, /const publisher = createGalleryAdminPreviewSealedPublisher\(\{\s*processor,/u)
  assert.match(source, /const readyRepository = createGalleryAdminPreviewReadyMutationRepository\(\{/u)
  assert.match(source, /createGalleryAdminPreviewReadyService\(\{ publisher, readyRepository \}\)/u)
  assert.equal(source.match(/new GalleryAdminPreviewRepository\(/gu)?.length, 1)
  assert.match(source, /new TrustedGalleryAdminPreviewMutationCommandFactory\(\{\s*reader: repository,/u)
  assert.match(source, /new TrustedGalleryAdminPreviewReconciliationOrchestrator\(repository\)/u)
  assert.match(source, /createGalleryAdminPreviewWorkflowCoordinator\(\{\s*pendingReader: repository,\s*initializeService,\s*claimService,\s*processor: failedService \?/u)
  assert.match(source, /return await processor\.process\(photoId\)/u)
  assert.match(source, /\} : processor,\s*publisher,\s*readyService,/u)
  assert.doesNotMatch(source, /return Object\.freeze\(\{[^}]*processor/u)
  assert.doesNotMatch(source, /return Object\.freeze\(\{[^}]*publisher/u)
  assert.doesNotMatch(source, /return Object\.freeze\(\{[^}]*readyRepository/u)
})

test('public root exposes only the privileged workflow method', () => {
  const fixture = dependencies()
  const root = createGalleryAdminPreviewCompositionRoot(fixture.value)
  assert.deepEqual(Object.keys(root), ['processPendingPhoto'])
  assert.equal(root.processPendingPhoto.length, 1)
  assert.deepEqual(fixture.calls, {
    d1: 0, get: 0, put: 0, worker: 0, now: 0, requestId: 0, attemptId: 0,
  })
})

test('root exposes no capability Repository verifier reader mutation retry or cleanup authority', () => {
  const root = createGalleryAdminPreviewCompositionRoot(dependencies().value)
  for (const forbidden of [
    'process', 'publish', 'ready', 'complete', 'verify', 'read', 'repository', 'processor',
    'publisher', 'capability', 'retry', 'cleanup', 'delete', 'put', 'prepare',
  ]) assert.equal(forbidden in root, false)
})

test('missing malformed accessor symbol extra-key and hostile dependencies fail closed', () => {
  const valid = dependencies().value
  for (const candidate of [
    null,
    {},
    { ...valid, database: {} },
    { ...valid, previewBucket: { get() {} } },
    { ...valid, imageWorkerFetcher: {} },
    { ...valid, now: '2026-10-26T00:00:00.000Z' },
    { ...valid, extra: true },
    Object.assign(Object.create(null), valid),
    { ...valid, [Symbol('unexpected')]: true },
    Object.defineProperty({ ...valid }, 'database', { enumerable: true, get() { return valid.database } }),
    new Proxy(valid, { ownKeys() { throw new Error('reflection') } }),
  ]) assert.throws(
    () => createGalleryAdminPreviewCompositionRoot(candidate),
    { name: 'TypeError', message: 'Trusted local Gallery Admin Preview dependencies are required.' },
  )
})

test('construction performs no HTTP Cloudflare D1 R2 Worker retry or cleanup operation', () => {
  const fixture = dependencies()
  const root = createGalleryAdminPreviewCompositionRoot(fixture.value)
  assert.deepEqual(Object.keys(root), ['processPendingPhoto'])
  assert.deepEqual(fixture.calls, {
    d1: 0, get: 0, put: 0, worker: 0, now: 0, requestId: 0, attemptId: 0,
  })
  assert.equal(typeof globalThis.Request, 'function')
  assert.equal(Object.hasOwn(root, 'fetch'), false)
})

test('missing Current runs Initialize Claim Process Publish READY through one trusted root', async () => {
  const fixture = await integrationFixture()
  const actual = await fixture.root.processPendingPhoto(PHOTO_ID)
  assert.deepEqual(actual, {
    outcome: 'READY_CONFIRMED', safeRetry: 'FORBIDDEN', cleanupAllowed: false,
  })
  assert.equal(fixture.current().status, 'READY')
  assert.equal(fixture.current().attempt_id, ATTEMPT_ID)
  assert.equal(fixture.current().object_key, DERIVATIVE_KEY)
  assert.equal(fixture.current().source_sha256, ORIGINAL_SHA)
  assert.equal(fixture.history().attempt_status, 'READY')
  assert.equal(fixture.history().claimed_source_sha256, ORIGINAL_SHA)
  assert.deepEqual(fixture.calls, {
    attemptId: 1, requestId: 2, worker: 2, originalGet: 1, derivativeGet: 1, put: 1, delete: 0,
  })
})

test('existing valid PENDING skips Initialize and completes the same capability chain', async () => {
  const fixture = await integrationFixture({ existingPending: true })
  assert.equal((await fixture.root.processPendingPhoto(PHOTO_ID)).outcome, 'READY_CONFIRMED')
  assert.equal(fixture.mutationSql.filter((sql) => sql.includes('INSERT INTO gallery_admin_preview_derivatives')).length, 0)
  assert.equal(fixture.current().status, 'READY')
  assert.equal(fixture.calls.attemptId, 1)
})

test('Initialize and Claim non-confirmed outcomes stop the next privileged stage', async () => {
  const initializeLoser = await integrationFixture({ skipInitializeMutation: true })
  assert.equal((await initializeLoser.root.processPendingPhoto(PHOTO_ID)).outcome, 'OUTCOME_UNKNOWN')
  assert.equal(initializeLoser.calls.attemptId, 0)
  assert.equal(initializeLoser.calls.worker, 0)
  assert.equal(initializeLoser.calls.put, 0)

  const claimLoser = await integrationFixture({ existingPending: true, skipClaimMutation: true })
  assert.equal((await claimLoser.root.processPendingPhoto(PHOTO_ID)).outcome, 'OUTCOME_UNKNOWN')
  assert.equal(claimLoser.calls.attemptId, 1)
  assert.equal(claimLoser.calls.worker, 0)
  assert.equal(claimLoser.calls.put, 0)
})

test('Initialize metadata extraction failure is distinct from statement execution rejection', async () => {
  const diagnostics = []
  const malformed = await integrationFixture({
    malformedInitializeMetadata: true,
    reportDiagnostic: (category) => diagnostics.push(category),
  })
  assert.equal((await malformed.root.processPendingPhoto(PHOTO_ID)).outcome, 'OUTCOME_UNKNOWN')
  assert.deepEqual(diagnostics, ['INITIALIZATION_METADATA_INVALID'])
  assert.equal(malformed.current(), undefined)
  assert.equal(malformed.calls.worker, 0)
  assert.equal(malformed.calls.put, 0)
})

test('restricted reporter observes only Initialize statement.run rejection without changing reconciliation', async () => {
  const captured = []
  const fixture = await integrationFixture({
    throwInitializeRun: true,
    reportInitializeRunException: (cause) => captured.push(cause),
  })
  const actual = await fixture.root.processPendingPhoto(PHOTO_ID)
  assert.equal(actual.outcome, 'OUTCOME_UNKNOWN')
  assert.equal(actual.safeRetry, 'FORBIDDEN')
  assert.equal(actual.cleanupAllowed, false)
  assert.equal(captured.length, 1)
  assert.equal(captured[0].message, 'restricted initialize run failure')
  assert.equal(fixture.current(), undefined)
  assert.equal(fixture.history(), undefined)
  assert.equal(fixture.calls.attemptId, 0)
  assert.equal(fixture.calls.worker, 0)
  assert.equal(fixture.calls.put, 0)
  assert.equal(fixture.mutationSql.filter((sql) => sql.includes('INSERT INTO gallery_admin_preview_derivatives')).length, 1)
})

test('restricted reporter failure cannot replace the Initialize outcome or trigger retry', async () => {
  const fixture = await integrationFixture({
    throwInitializeRun: true,
    reportInitializeRunException: () => { throw new Error('restricted reporter unavailable') },
  })
  const actual = await fixture.root.processPendingPhoto(PHOTO_ID)
  assert.equal(actual.outcome, 'OUTCOME_UNKNOWN')
  assert.equal(actual.safeRetry, 'FORBIDDEN')
  assert.equal(actual.cleanupAllowed, false)
  assert.equal(fixture.current(), undefined)
  assert.equal(fixture.mutationSql.filter((sql) => sql.includes('INSERT INTO gallery_admin_preview_derivatives')).length, 1)
  assert.equal(fixture.calls.worker, 0)
  assert.equal(fixture.calls.put, 0)
})

test('Processor Publisher and READY failures stop without retry cleanup or capability leakage', async () => {
  const processorFailure = await integrationFixture({ originalMissing: true })
  assert.equal((await processorFailure.root.processPendingPhoto(PHOTO_ID)).outcome, 'OUTCOME_UNKNOWN')
  assert.equal(processorFailure.calls.worker, 0)
  assert.equal(processorFailure.calls.put, 0)

  const publisherFailure = await integrationFixture({ putFailure: true })
  assert.equal((await publisherFailure.root.processPendingPhoto(PHOTO_ID)).outcome, 'OUTCOME_UNKNOWN')
  assert.equal(publisherFailure.calls.put, 1)
  assert.equal(publisherFailure.calls.delete, 0)
  assert.equal(publisherFailure.current().status, 'PROCESSING')

  const readyFailure = await integrationFixture({ skipReadyMutation: true })
  assert.equal((await readyFailure.root.processPendingPhoto(PHOTO_ID)).outcome, 'OUTCOME_UNKNOWN')
  assert.equal(readyFailure.calls.put, 1)
  assert.equal(readyFailure.calls.delete, 0)
  assert.equal(readyFailure.current().status, 'PROCESSING')
})

test('invalid photoId and hostile root dependencies fail closed without mutation', async () => {
  const fixture = await integrationFixture()
  assert.equal((await fixture.root.processPendingPhoto('photo_invalid')).outcome, 'DATA_INTEGRITY_FAILURE')
  assert.equal(fixture.mutationSql.length, 0)
  const valid = dependencies().value
  const hostile = new Proxy(valid, { getOwnPropertyDescriptor() { throw new Error('reflection') } })
  assert.throws(() => createGalleryAdminPreviewCompositionRoot(hostile), TypeError)
})

async function integrationFixture(options = {}) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON')
  for (const migration of migrations) sqlite.exec(migration)
  sqlite.prepare(`INSERT INTO gallery_submissions
    (id, source, status, draft_expires_at, expected_photo_count, created_at)
    VALUES (?, 'admin', 'pending', ?, 1, ?)`)
    .run(SUBMISSION_ID, '2026-10-27T00:00:00.000Z', CREATED_AT)
  sqlite.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, original_object_key, original_sha256, original_mime_type,
    original_bytes, rejected_at, purge_after, created_at, updated_at
  ) VALUES (?, ?, 'pending', 0, 'upload-root', '2026-10-26', '攝影者 📷',
    ?, ?, 'image/webp', ?, NULL, NULL, ?, ?)`)
    .run(PHOTO_ID, SUBMISSION_ID, ORIGINAL_KEY, ORIGINAL_SHA, ORIGINAL.byteLength, CREATED_AT, CREATED_AT)
  if (options.existingPending) {
    sqlite.prepare(`INSERT INTO gallery_admin_preview_derivatives (
      photo_id, version, status, revision, created_at, updated_at
    ) VALUES (?, 1, 'PENDING', 0, ?, ?)`)
      .run(PHOTO_ID, CREATED_AT, CREATED_AT)
  }
  const calls = {
    attemptId: 0, requestId: 0, worker: 0, originalGet: 0, derivativeGet: 0,
    put: 0, delete: 0,
  }
  const mutationSql = []
  const database = new SQLiteD1Database(sqlite, options, mutationSql)
  const objects = new Map([[ORIGINAL_KEY, { bytes: ORIGINAL, contentType: 'image/webp' }]])
  const previewBucket = {
    async get(key) {
      const original = key === ORIGINAL_KEY
      if (original) calls.originalGet += 1
      else calls.derivativeGet += 1
      if (original && options.originalMissing) return null
      const stored = objects.get(key)
      if (!stored) return null
      return {
        key, size: stored.bytes.byteLength,
        httpMetadata: { contentType: stored.contentType },
        async arrayBuffer() { return buffer(stored.bytes) },
      }
    },
    async put(key, bytes) {
      calls.put += 1
      if (options.putFailure) throw new Error('ambiguous local PUT')
      const stored = new Uint8Array(bytes)
      objects.set(key, { bytes: stored.slice(), contentType: 'image/webp' })
      return { key, size: stored.byteLength, etag: 'etag', version: 'version' }
    },
    async delete() { calls.delete += 1 },
  }
  const imageWorkerFetcher = {
    async fetch(request) {
      calls.worker += 1
      const form = await request.formData()
      const requestId = form.get('request_id')
      if (request.url.endsWith('/process/v1')) {
        return processResponse(requestId, String(form.get('photographer_name')))
      }
      return validationResponse(requestId)
    },
  }
  const timestamps = [CREATED_AT, CLAIMED_AT, COMPLETED_AT]
  const root = createGalleryAdminPreviewCompositionRoot({
    database,
    previewBucket,
    imageWorkerFetcher,
    now: () => timestamps.shift() ?? COMPLETED_AT,
    nextRequestId: () => `trusted_request_${String(++calls.requestId).padStart(4, '0')}`,
    createAttemptId: () => { calls.attemptId += 1; return ATTEMPT_ID },
    reportDiagnostic: options.reportDiagnostic,
    reportInitializeRunException: options.reportInitializeRunException,
  })
  return {
    root, calls, mutationSql,
    current: () => sqlite.prepare('SELECT * FROM gallery_admin_preview_derivatives WHERE photo_id = ?').get(PHOTO_ID),
    history: () => sqlite.prepare('SELECT * FROM gallery_admin_preview_attempts WHERE photo_id = ?').get(PHOTO_ID),
  }
}

class SQLiteD1Statement {
  constructor(owner, sql, values = []) { this.owner = owner; this.sql = sql; this.values = values }
  bind(...values) { return new SQLiteD1Statement(this.owner, this.sql, values) }
  async first() { return this.owner.sqlite.prepare(this.sql).get(...this.values) ?? null }
  async run() {
    this.owner.mutationSql.push(this.sql)
    if (this.owner.options.throwInitializeRun
      && this.sql.includes('INSERT INTO gallery_admin_preview_derivatives')) {
      throw new Error('restricted initialize run failure')
    }
    if (this.owner.options.malformedInitializeMetadata
      && this.sql.includes('INSERT INTO gallery_admin_preview_derivatives')) return {}
    if ((this.owner.options.skipInitializeMutation && this.sql.includes('INSERT INTO gallery_admin_preview_derivatives'))
      || (this.owner.options.skipClaimMutation && this.sql.includes("SET status = 'PROCESSING'"))
      || (this.owner.options.skipReadyMutation && this.sql.includes("SET status = 'READY'"))) {
      return { meta: { changes: 0 } }
    }
    const result = this.owner.sqlite.prepare(this.sql).run(...this.values)
    return { meta: { changes: Number(result.changes) } }
  }
}

class SQLiteD1Database {
  constructor(sqlite, options, mutationSql) {
    this.sqlite = sqlite; this.options = options; this.mutationSql = mutationSql
  }
  prepare(sql) { return new SQLiteD1Statement(this, sql) }
}

function processResponse(requestId, photographerName) {
  const metadata = {
    protocolVersion: '1', requestId,
    source: {
      detectedMimeType: 'image/webp', width: 600, height: 800, orientation: 1,
      sha256: ORIGINAL_SHA,
    },
    watermarkText: `© ${photographerName} | Photo Gallery`,
    display: { mimeType: 'image/webp', width: 600, height: 800 },
    thumbnail: { mimeType: 'image/webp', width: 360, height: 480 },
  }
  const form = new FormData()
  form.set('metadata', JSON.stringify(metadata))
  form.set('display', new Blob([DISPLAY], { type: 'image/webp' }), 'display.webp')
  form.set('thumbnail', new Blob([THUMBNAIL], { type: 'image/webp' }), 'thumbnail.webp')
  return new Response(form, { status: 200, headers: { 'cache-control': 'no-store' } })
}

function validationResponse(requestId) {
  return new Response(JSON.stringify({
    protocolVersion: '1', requestId,
    source: {
      detectedMimeType: 'image/webp', width: 360, height: 480, orientation: 1,
      isAnimated: false, sha256: THUMBNAIL_SHA,
    },
    validation: { decoder: 'cloudflare-images', probeFormat: 'image/webp' },
  }), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
}

function webpLossless(width, height) {
  const w = width - 1; const h = height - 1
  const payload = Uint8Array.of(0x2f, w & 255, ((w >> 8) & 63) | ((h & 3) << 6), (h >> 2) & 255, (h >> 10) & 15)
  const chunk = new Uint8Array(8 + payload.length + 1)
  chunk.set(new TextEncoder().encode('VP8L')); chunk[4] = payload.length; chunk.set(payload, 8)
  const result = new Uint8Array(12 + chunk.length)
  result.set(new TextEncoder().encode('RIFF')); result[4] = 4 + chunk.length
  result.set(new TextEncoder().encode('WEBP'), 8); result.set(chunk, 12)
  return result
}

function buffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}
