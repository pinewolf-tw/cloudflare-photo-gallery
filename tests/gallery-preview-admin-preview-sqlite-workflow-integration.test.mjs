import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import { createGalleryAdminPreviewCompositionRoot } from '../gallery-preview/functions/_lib/galleryAdminPreviewCompositionRoot.ts'

const SUBMISSION_ID = 'submission_223e4567-e89b-42d3-a456-426614174000'
const PHOTO_ID = 'photo_223e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_223e4567-e89b-42d3-a456-426614174002'
const OBJECT_ID = 'object_223e4567-e89b-42d3-a456-426614174003'
const CREATED_AT = '2026-10-26T01:00:00.000Z'
const CLAIMED_AT = '2026-10-26T01:01:00.000Z'
const COMPLETED_AT = '2026-10-26T01:02:00.000Z'
const ORIGINAL_KEY = `originals/${SUBMISSION_ID}/${PHOTO_ID}/${OBJECT_ID}`
const DERIVATIVE_KEY = `admin-preview/${PHOTO_ID}/v2/${ATTEMPT_ID}/preview.webp`
const ORIGINAL = webpLossless(600, 800)
const DIFFERENT_ORIGINAL = webpLossless(601, 800)
const THUMBNAIL = webpLossless(360, 480)
const DISPLAY = webpLossless(600, 800)
const ORIGINAL_SHA = sha256(ORIGINAL)
const THUMBNAIL_SHA = sha256(THUMBNAIL)
const migrations = await Promise.all([
  '0001_gallery.sql',
  '0003_gallery_admin_preview_derivatives.sql',
  '0004_gallery_admin_preview_claimed_source.sql',
].map((name) => readFile(new URL(`../migrations/gallery/${name}`, import.meta.url), 'utf8')))
const deployedMigrations = await Promise.all([
  '0001_gallery.sql',
  '0002_gallery_business_idempotency.sql',
  '0003_gallery_admin_preview_derivatives.sql',
  '0004_gallery_admin_preview_claimed_source.sql',
  '0005_gallery_admin_preview_audit_preparation.sql',
  '0006_gallery_d1_timestamp_constraints.sql',
  '0007_gallery_upload_request_hash.sql',
].map((name) => readFile(new URL(`../migrations/gallery/${name}`, import.meta.url), 'utf8')))

test('missing Current runs the real SQLite workflow through READY', async () => {
  const fixture = workflowFixture()
  const result = await fixture.root.processPendingPhoto(PHOTO_ID)
  assertWorkflow(result, 'READY_CONFIRMED')
  assertReady(fixture)
  assert.deepEqual(fixture.calls, expectedCalls())
})

test('existing PENDING skips Initialize and runs Claim through READY', async () => {
  const fixture = workflowFixture({ existingPending: true })
  assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'READY_CONFIRMED')
  assertReady(fixture)
  assert.equal(fixture.mutations.filter((sql) => sql.includes('INSERT INTO gallery_admin_preview_derivatives')).length, 0)
})

for (const scenario of [
  ['Initialize CAS zero-row', { initializeZero: true }, 'OUTCOME_UNKNOWN'],
  ['Initialize D1 exception', { initializeThrow: true }, 'OUTCOME_UNKNOWN'],
  ['Claim CAS zero-row', { existingPending: true, claimZero: true }, 'OUTCOME_UNKNOWN'],
  ['Claim D1 exception', { existingPending: true, claimThrow: true }, 'OUTCOME_UNKNOWN'],
]) test(scenario[0], async () => {
  const fixture = workflowFixture(scenario[1])
  assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), scenario[2])
  assert.equal(fixture.calls.worker, 0)
  assert.equal(fixture.calls.put, 0)
  assertNoUnsafeEffects(fixture)
})

test('stale PROCESSING session stops before original R2 read', async () => {
  const fixture = workflowFixture({ retireAfterClaim: true })
  assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'STATE_CHANGED')
  assert.equal(fixture.current().status, 'RETIRED')
  assert.equal(fixture.calls.originalGet, 0)
  assertNoUnsafeEffects(fixture)
})

test('original R2 GET failure and actual SHA mismatch fail closed', async () => {
  for (const options of [{ originalGetThrow: true }, { originalShaMismatch: true }]) {
    const fixture = workflowFixture(options)
    assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'OUTCOME_UNKNOWN')
    assert.equal(fixture.current().status, 'PROCESSING')
    assert.equal(fixture.calls.put, 0)
    assertNoUnsafeEffects(fixture)
  }
})

test('Image Worker unavailable and malformed response fail closed', async () => {
  for (const options of [{ workerThrow: true }, { workerMalformed: true }]) {
    const fixture = workflowFixture(options)
    assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'OUTCOME_UNKNOWN')
    assert.equal(fixture.current().status, 'PROCESSING')
    assert.equal(fixture.calls.put, 0)
    assertNoUnsafeEffects(fixture)
  }
})

test('confirmed pre-publication Worker response failure closes only its own attempt', async () => {
  const fixture = workflowFixture({
    workerMalformed: true, enablePrePublicationFailureTransition: true, useDeployedMigrations: true,
  })
  assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'OUTCOME_UNKNOWN')
  assert.equal(fixture.current().status, 'FAILED')
  assert.equal(fixture.current().revision, 2)
  assert.equal(fixture.history().attempt_status, 'FAILED')
  assert.equal(fixture.history().put_outcome, 'UNKNOWN')
  assert.equal(fixture.photo().status, 'pending')
  assert.equal(fixture.calls.put, 0)
  const mutations = [...fixture.mutations]
  assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'STATE_CHANGED')
  assert.deepEqual(fixture.mutations, mutations)
  assertNoUnsafeEffects(fixture)
})

test('a second request identifies the existing PROCESSING claim without new side effects', async () => {
  const fixture = workflowFixture({ workerThrow: true })
  assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'OUTCOME_UNKNOWN')
  const calls = { ...fixture.calls }
  const mutations = [...fixture.mutations]

  assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'PREVIEW_PROCESSING')
  assert.deepEqual(fixture.calls, calls)
  assert.deepEqual(fixture.mutations, mutations)
  assert.equal(fixture.current().status, 'PROCESSING')
  assertNoUnsafeEffects(fixture)
})

test('binding timeout and an ambiguous R2 write retain the claim and stop a later request', async () => {
  for (const [options, diagnostic] of [
    [{ workerTimeout: true }, 'IMAGE_WORKER_UNAVAILABLE'],
    [{ putCommitThenThrow: true, derivativeReadbackUnavailable: true }, 'PREVIEW_PUBLICATION_NOT_CONFIRMED'],
  ]) {
    const diagnostics = []
    const fixture = workflowFixture({ ...options, enablePrePublicationFailureTransition: true,
      reportDiagnostic: (stage) => diagnostics.push(stage) })
    assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'OUTCOME_UNKNOWN')
    assert.deepEqual(diagnostics, [diagnostic])
    const derivative = fixture.objects.get(DERIVATIVE_KEY)
    const calls = { ...fixture.calls }
    const mutations = [...fixture.mutations]

    assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'PREVIEW_PROCESSING')
    assert.deepEqual(fixture.calls, calls)
    assert.deepEqual(fixture.mutations, mutations)
    assert.equal(fixture.history().put_outcome, 'UNKNOWN')
    assert.equal(fixture.objects.get(DERIVATIVE_KEY), derivative)
    assert.equal(Boolean(derivative), Boolean(options.putCommitThenThrow))
    assertNoUnsafeEffects(fixture)
  }
})

test('R2 commit followed by an exception reaches READY only with exact read-back', async () => {
  const fixture = workflowFixture({ putCommitThenThrow: true })
  assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'READY_CONFIRMED')
  assertReady(fixture)
  assert.equal(fixture.calls.put, 1)
})

test('an in-flight claim tolerates a second request without a parallel Worker call', async () => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const fixture = workflowFixture({
    async beforeProcess() {
      started.resolve()
      await release.promise
    },
  })
  const first = fixture.root.processPendingPhoto(PHOTO_ID)
  await started.promise
  try {
    assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'PREVIEW_PROCESSING')
    assert.equal(fixture.calls.worker, 1)
    assert.equal(fixture.calls.put, 0)
  } finally {
    release.resolve()
  }
  assertWorkflow(await first, 'READY_CONFIRMED')
  assertReady(fixture)
  assert.equal(fixture.calls.put, 1)
})

test('R2 conditional conflict without exact object is rejected', async () => {
  const fixture = workflowFixture({ putConflict: true })
  assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'STATE_CHANGED')
  assert.equal(fixture.calls.put, 1)
  assert.equal(fixture.current().status, 'PROCESSING')
  assertNoUnsafeEffects(fixture)
})

test('R2 PUT unknown and exact GET key mismatch never reach READY', async () => {
  for (const options of [{ putThrow: true }, { derivativeReadbackWrongKey: true }]) {
    const fixture = workflowFixture(options)
    assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'OUTCOME_UNKNOWN')
    assert.equal(fixture.calls.put, 1)
    assert.equal(fixture.current().status, 'PROCESSING')
    assertNoUnsafeEffects(fixture)
  }
})

test('READY CAS zero-row and throw-before-commit remain unconfirmed', async () => {
  for (const options of [{ readyZero: true }, { readyThrow: true }]) {
    const fixture = workflowFixture(options)
    assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'OUTCOME_UNKNOWN')
    assert.equal(fixture.current().status, 'PROCESSING')
    assertNoUnsafeEffects(fixture)
  }
})

test('READY commit-then-throw is confirmed only by authoritative reread', async () => {
  const fixture = workflowFixture({ readyCommitThenThrow: true })
  assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'READY_CONFIRMED')
  assertReady(fixture)
  assert.equal(fixture.readyDispatches, 1)
})

test('Initialize and Claim commit-then-throw continue only after authoritative reconciliation', async () => {
  for (const options of [{ initializeCommitThenThrow: true }, { claimCommitThenThrow: true }]) {
    const fixture = workflowFixture(options)
    assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'READY_CONFIRMED')
    assertReady(fixture)
    assert.equal(fixture.calls.put, 1)
  }
})

test('real SQLite READY History trigger ABORT rolls back the statement', async () => {
  const fixture = workflowFixture({ readyTriggerAbort: true })
  assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'OUTCOME_UNKNOWN')
  assert.equal(fixture.current().status, 'PROCESSING')
  assert.equal(fixture.current().revision, 1)
  assert.equal(fixture.history().attempt_status, 'PROCESSING')
  assert.equal(fixture.history().put_outcome, 'UNKNOWN')
  assert.equal(fixture.readyDispatches, 1)
  assertNoUnsafeEffects(fixture)
})

test('READY commit-then-throw with unavailable reread remains unknown', async () => {
  const fixture = workflowFixture({ readyCommitThenThrow: true, readyReadFailure: true })
  assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'OUTCOME_UNKNOWN')
  assert.equal(fixture.current().status, 'READY')
  assertNoUnsafeEffects(fixture)
})

test('concurrent FAILED after publication prevents cross-state READY', async () => {
  const fixture = workflowFixture({ failAfterPut: true })
  assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'STATE_CHANGED')
  assert.equal(fixture.current().status, 'FAILED')
  assert.equal(fixture.history().attempt_status, 'FAILED')
  assertNoUnsafeEffects(fixture)
})

test('Photo moderation change after publication prevents READY', async () => {
  const fixture = workflowFixture({ moderateAfterPut: true })
  assertWorkflow(await fixture.root.processPendingPhoto(PHOTO_ID), 'OUTCOME_UNKNOWN')
  assert.equal(fixture.current().status, 'PROCESSING')
  assert.equal(fixture.photo().status, 'approved')
  assertNoUnsafeEffects(fixture)
})

test('every fixture is isolated and never reuses SQLite or R2 state', async () => {
  const first = workflowFixture()
  const second = workflowFixture()
  await first.root.processPendingPhoto(PHOTO_ID)
  assert.equal(first.current().status, 'READY')
  assert.equal(second.current(), undefined)
  assert.equal(second.objects.has(DERIVATIVE_KEY), false)
})

function workflowFixture(options = {}) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON')
  for (const migration of options.useDeployedMigrations ? deployedMigrations : migrations) sqlite.exec(migration)
  sqlite.prepare(`INSERT INTO gallery_submissions
    (id, source, status, draft_expires_at, expected_photo_count, created_at)
    VALUES (?, 'admin', 'pending', ?, 1, ?)`)
    .run(SUBMISSION_ID, '2026-10-27T01:00:00.000Z', CREATED_AT)
  sqlite.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, original_object_key, original_sha256, original_mime_type,
    original_bytes, rejected_at, purge_after, created_at, updated_at
  ) VALUES (?, ?, 'pending', 0, 'upload-workflow', '2026-10-26', '攝影者 📷',
    ?, ?, 'image/webp', ?, NULL, NULL, ?, ?)`)
    .run(PHOTO_ID, SUBMISSION_ID, ORIGINAL_KEY, ORIGINAL_SHA, ORIGINAL.byteLength, CREATED_AT, CREATED_AT)
  if (options.existingPending) sqlite.prepare(`INSERT INTO gallery_admin_preview_derivatives
    (photo_id, version, status, revision, created_at, updated_at)
    VALUES (?, 1, 'PENDING', 0, ?, ?)`).run(PHOTO_ID, CREATED_AT, CREATED_AT)
  if (options.readyTriggerAbort) sqlite.exec(`CREATE TRIGGER test_workflow_ready_history_abort
    BEFORE UPDATE OF attempt_status ON gallery_admin_preview_attempts
    WHEN NEW.attempt_status = 'READY'
    BEGIN SELECT RAISE(ABORT, 'test workflow READY history abort'); END`)

  const calls = {
    attemptId: 0, requestId: 0, worker: 0, originalGet: 0, derivativeGet: 0,
    put: 0, delete: 0,
  }
  const mutations = []
  const database = new SQLiteD1Database(sqlite, options, mutations)
  const originalBytes = options.originalShaMismatch ? DIFFERENT_ORIGINAL : ORIGINAL
  const objects = new Map([[ORIGINAL_KEY, { bytes: originalBytes, contentType: 'image/webp' }]])
  const previewBucket = {
    async get(key) {
      const original = key === ORIGINAL_KEY
      if (original) calls.originalGet += 1
      else calls.derivativeGet += 1
      if (original && options.originalGetThrow) throw new Error('local R2 GET failure')
      if (!original && options.derivativeReadbackUnavailable) throw new Error('local read-back unavailable')
      const stored = objects.get(key)
      if (!stored) return null
      return {
        key: !original && options.derivativeReadbackWrongKey ? `${key}.wrong` : key,
        size: stored.bytes.byteLength,
        httpMetadata: { contentType: stored.contentType },
        async arrayBuffer() { return buffer(stored.bytes) },
      }
    },
    async put(key, bytes) {
      calls.put += 1
      if (options.putThrow) throw new Error('ambiguous local PUT')
      if (options.putConflict) return null
      const stored = new Uint8Array(bytes)
      objects.set(key, { bytes: stored.slice(), contentType: 'image/webp' })
      if (options.putCommitThenThrow) throw new Error('local PUT acknowledgement lost')
      if (options.failAfterPut) sqlite.prepare(`UPDATE gallery_admin_preview_derivatives
        SET status = 'FAILED', error_code = 'PROCESSING_FAILED', revision = 2, updated_at = ?
        WHERE photo_id = ?`).run(COMPLETED_AT, PHOTO_ID)
      if (options.moderateAfterPut) sqlite.prepare(
        "UPDATE gallery_photos SET status = 'approved', updated_at = ? WHERE id = ?",
      ).run(COMPLETED_AT, PHOTO_ID)
      return { key, size: stored.byteLength, etag: 'etag', version: 'version' }
    },
    async delete() { calls.delete += 1 },
  }
  const imageWorkerFetcher = {
    async fetch(request) {
      calls.worker += 1
      if (options.workerThrow) throw new Error('local Worker unavailable')
      if (options.workerTimeout) throw new DOMException('local Worker timed out', 'TimeoutError')
      if (options.workerMalformed) return new Response('{', {
        status: 200, headers: { 'content-type': 'application/json' },
      })
      if (request.url.endsWith('/process/v1')) await options.beforeProcess?.()
      const form = await request.formData()
      const requestId = form.get('request_id')
      return request.url.endsWith('/process/v1')
        ? processResponse(requestId, String(form.get('photographer_name')))
        : validationResponse(requestId)
    },
  }
  const timestamps = [CREATED_AT, CLAIMED_AT, COMPLETED_AT]
  const root = createGalleryAdminPreviewCompositionRoot({
    database,
    previewBucket,
    imageWorkerFetcher,
    now: () => timestamps.shift() ?? COMPLETED_AT,
    nextRequestId: () => `trusted_workflow_${String(++calls.requestId).padStart(4, '0')}`,
    createAttemptId: () => { calls.attemptId += 1; return ATTEMPT_ID },
    reportDiagnostic: options.reportDiagnostic,
    enablePrePublicationFailureTransition: options.enablePrePublicationFailureTransition,
  })
  return {
    root, calls, mutations, objects,
    get readyDispatches() { return database.readyDispatches },
    current: () => sqlite.prepare(
      'SELECT * FROM gallery_admin_preview_derivatives WHERE photo_id = ?',
    ).get(PHOTO_ID),
    history: () => sqlite.prepare(
      'SELECT * FROM gallery_admin_preview_attempts WHERE photo_id = ?',
    ).get(PHOTO_ID),
    photo: () => sqlite.prepare('SELECT * FROM gallery_photos WHERE id = ?').get(PHOTO_ID),
  }
}

class SQLiteD1Statement {
  constructor(owner, sql, values = []) { this.owner = owner; this.sql = sql; this.values = values }
  bind(...values) { return new SQLiteD1Statement(this.owner, this.sql, values) }
  async first() {
    if (this.owner.options.readyReadFailure && this.owner.readyAttempted) throw new Error('read unavailable')
    return this.owner.sqlite.prepare(this.sql).get(...this.values) ?? null
  }
  async run() {
    this.owner.mutations.push(this.sql)
    const operation = mutationOperation(this.sql)
    if (operation === 'INITIALIZE' && this.owner.options.initializeThrow) throw new Error('initialize failure')
    if (operation === 'CLAIM' && this.owner.options.claimThrow) throw new Error('claim failure')
    if (operation === 'READY') {
      this.owner.readyAttempted = true
      this.owner.readyDispatches += 1
      if (this.owner.options.readyThrow) throw new Error('READY failure')
    }
    if ((operation === 'INITIALIZE' && this.owner.options.initializeZero)
      || (operation === 'CLAIM' && this.owner.options.claimZero)
      || (operation === 'READY' && this.owner.options.readyZero)) return { meta: { changes: 0 } }
    const result = this.owner.sqlite.prepare(this.sql).run(...this.values)
    if (operation === 'CLAIM' && this.owner.options.retireAfterClaim) {
      this.owner.sqlite.prepare(`UPDATE gallery_admin_preview_derivatives
        SET status = 'RETIRED', revision = 2, updated_at = ? WHERE photo_id = ?`)
        .run(COMPLETED_AT, PHOTO_ID)
    }
    if (operation === 'INITIALIZE' && this.owner.options.initializeCommitThenThrow) {
      throw new Error('after Initialize commit')
    }
    if (operation === 'CLAIM' && this.owner.options.claimCommitThenThrow) {
      throw new Error('after Claim commit')
    }
    if (operation === 'READY' && this.owner.options.readyCommitThenThrow) throw new Error('after commit')
    return { meta: { changes: Number(result.changes) } }
  }
}

class SQLiteD1Database {
  constructor(sqlite, options, mutations) {
    this.sqlite = sqlite
    this.options = options
    this.mutations = mutations
    this.readyAttempted = false
    this.readyDispatches = 0
  }
  prepare(sql) { return new SQLiteD1Statement(this, sql) }
}

function mutationOperation(sql) {
  if (sql.includes('INSERT INTO gallery_admin_preview_derivatives')) return 'INITIALIZE'
  if (sql.includes("SET status = 'PROCESSING'")) return 'CLAIM'
  if (sql.includes("SET status = 'READY'")) return 'READY'
  return 'OTHER'
}

function assertReady(fixture) {
  const current = fixture.current()
  const history = fixture.history()
  assert.equal(current.status, 'READY')
  assert.equal(current.revision, 2)
  assert.equal(current.attempt_id, ATTEMPT_ID)
  assert.equal(current.object_key, DERIVATIVE_KEY)
  assert.equal(current.claimed_source_sha256, ORIGINAL_SHA)
  assert.equal(current.source_sha256, ORIGINAL_SHA)
  assert.equal(history.attempt_status, 'READY')
  assert.equal(history.put_outcome, 'STORED')
  assert.equal(history.attempt_id, ATTEMPT_ID)
  assert.equal(history.exact_object_key, DERIVATIVE_KEY)
  assert.equal(history.claimed_source_sha256, ORIGINAL_SHA)
  assert.equal(fixture.objects.has(DERIVATIVE_KEY), true)
  assert.equal(sha256(fixture.objects.get(DERIVATIVE_KEY).bytes), THUMBNAIL_SHA)
}

function assertWorkflow(actual, outcome) {
  assert.deepEqual(actual, { outcome, safeRetry: 'FORBIDDEN', cleanupAllowed: false })
}

function assertNoUnsafeEffects(fixture) {
  assert.equal(fixture.calls.delete, 0)
  assert.ok(fixture.calls.put <= 1)
  assert.ok(fixture.readyDispatches <= 1)
}

function expectedCalls() {
  return {
    attemptId: 1, requestId: 2, worker: 2, originalGet: 1,
    derivativeGet: 1, put: 1, delete: 0,
  }
}

function processResponse(requestId, photographerName) {
  const form = new FormData()
  form.set('metadata', JSON.stringify({
    protocolVersion: '1', requestId,
    source: {
      detectedMimeType: 'image/webp', width: 600, height: 800, orientation: 1,
      sha256: ORIGINAL_SHA,
    },
    watermarkText: `© ${photographerName} | Photo Gallery`,
    display: { mimeType: 'image/webp', width: 600, height: 800 },
    thumbnail: { mimeType: 'image/webp', width: 360, height: 480 },
  }))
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
  const encodedWidth = width - 1
  const encodedHeight = height - 1
  const payload = Uint8Array.of(
    0x2f,
    encodedWidth & 255,
    ((encodedWidth >> 8) & 63) | ((encodedHeight & 3) << 6),
    (encodedHeight >> 2) & 255,
    (encodedHeight >> 10) & 15,
  )
  const chunk = new Uint8Array(8 + payload.length + 1)
  chunk.set(new TextEncoder().encode('VP8L'))
  chunk[4] = payload.length
  chunk.set(payload, 8)
  const result = new Uint8Array(12 + chunk.length)
  result.set(new TextEncoder().encode('RIFF'))
  result[4] = 4 + chunk.length
  result.set(new TextEncoder().encode('WEBP'), 8)
  result.set(chunk, 12)
  return result
}

function buffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}
