import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import {
  GalleryAdminPreviewRepository,
  GalleryAdminPreviewRepositoryError,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewRepository.ts'
import * as reconciliation from '../gallery-preview/functions/_lib/galleryAdminPreviewReconciliation.ts'

const SUBMISSION_ID = 'submission_123e4567-e89b-42d3-a456-426614174000'
const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174002'
const OTHER_ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174003'
const CREATED_AT = '2026-10-24T00:00:00.000Z'
const CLAIMED_AT = '2026-10-24T00:01:00.000Z'
const COMPLETED_AT = '2026-10-24T00:02:00.000Z'
const RETIRED_AT = '2026-10-24T00:03:00.000Z'
const SOURCE_SHA256 = 'c'.repeat(64)
const OTHER_SHA256 = 'd'.repeat(64)

const migrations = await Promise.all([
  '0001_gallery.sql',
  '0003_gallery_admin_preview_derivatives.sql',
  '0004_gallery_admin_preview_claimed_source.sql',
].map((name) => readFile(new URL(`../migrations/gallery/${name}`, import.meta.url), 'utf8')))

function objectKey(attemptId = ATTEMPT_ID) {
  return `admin-preview/${PHOTO_ID}/v2/${attemptId}/preview.webp`
}

class SQLiteD1Statement {
  constructor(owner, sql, values = []) {
    this.owner = owner
    this.sql = sql
    this.values = values
  }

  bind(...values) {
    return new SQLiteD1Statement(this.owner, this.sql, values)
  }

  async first() {
    if (this.owner.failure !== null) throw this.owner.failure
    const row = this.owner.database.prepare(this.sql).get(...this.values) ?? null
    return row === null || this.owner.transform === null ? row : this.owner.transform(row)
  }
}

class SQLiteD1Database {
  constructor(database) {
    this.database = database
    this.failure = null
    this.transform = null
    this.preparedSql = []
  }

  prepare(sql) {
    this.preparedSql.push(sql)
    return new SQLiteD1Statement(this, sql)
  }
}

async function fixture() {
  const database = new DatabaseSync(':memory:')
  database.exec('PRAGMA foreign_keys = ON')
  for (const migration of migrations) database.exec(migration)
  database.prepare(`INSERT INTO gallery_submissions
    (id, source, status, draft_expires_at, expected_photo_count, created_at)
    VALUES (?, 'admin', 'pending', ?, 1, ?)`)
    .run(SUBMISSION_ID, '2026-10-25T00:00:00.000Z', CREATED_AT)
  database.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, original_object_key, original_sha256, original_mime_type,
    original_bytes, rejected_at, purge_after, created_at, updated_at
  ) VALUES (?, ?, 'pending', 0, 'upload-1', '2026-10-24', 'Photographer',
    ?, ?, 'image/jpeg', 1024, NULL, NULL, ?, ?)`)
    .run(PHOTO_ID, SUBMISSION_ID, `originals/${PHOTO_ID}.jpg`, SOURCE_SHA256,
      CREATED_AT, CREATED_AT)
  const d1 = new SQLiteD1Database(database)
  return { database, d1, repository: new GalleryAdminPreviewRepository(d1) }
}

function initialize(database) {
  return database.prepare(`INSERT INTO gallery_admin_preview_derivatives (
    photo_id, version, status, revision, created_at, updated_at
  ) VALUES (?, 1, 'PENDING', 0, ?, ?)`).run(PHOTO_ID, CREATED_AT, CREATED_AT)
}

function claim(database, {
  attemptId = ATTEMPT_ID,
  claimedSourceSha256 = SOURCE_SHA256,
  updatedAt = CLAIMED_AT,
} = {}) {
  return database.prepare(`UPDATE gallery_admin_preview_derivatives
    SET status = 'PROCESSING', version = 2, attempt_id = ?, object_key = ?,
        claimed_source_sha256 = ?, revision = revision + 1, updated_at = ?
    WHERE photo_id = ? AND status = 'PENDING' AND version = 1 AND revision = 0`)
    .run(attemptId, objectKey(attemptId), claimedSourceSha256, updatedAt, PHOTO_ID)
}

function completeReady(database) {
  return database.prepare(`UPDATE gallery_admin_preview_derivatives
    SET status = 'READY', source_sha256 = ?, mime_type = 'image/webp',
        byte_length = 1024, width = 480, height = 320, completed_at = ?,
        updated_at = ?, revision = revision + 1
    WHERE photo_id = ? AND status = 'PROCESSING' AND version = 2
      AND attempt_id = ? AND object_key = ? AND revision = 1`)
    .run(SOURCE_SHA256, COMPLETED_AT, COMPLETED_AT, PHOTO_ID, ATTEMPT_ID, objectKey())
}

function completeFailed(database) {
  return database.prepare(`UPDATE gallery_admin_preview_derivatives
    SET status = 'FAILED', error_code = 'WORKER_FAILED', updated_at = ?,
        revision = revision + 1
    WHERE photo_id = ? AND status = 'PROCESSING' AND version = 2
      AND attempt_id = ? AND object_key = ? AND revision = 1`)
    .run(COMPLETED_AT, PHOTO_ID, ATTEMPT_ID, objectKey())
}

function retire(database, expectedStatus, expectedRevision) {
  return database.prepare(`UPDATE gallery_admin_preview_derivatives
    SET status = 'RETIRED', updated_at = ?, revision = revision + 1
    WHERE photo_id = ? AND status = ? AND revision = ?`)
    .run(RETIRED_AT, PHOTO_ID, expectedStatus, expectedRevision)
}

function initializeCommand(executorReport = 'NONE') {
  return { photoId: PHOTO_ID, createdAt: CREATED_AT, updatedAt: CREATED_AT, executorReport }
}

function claimCommand(executorReport = 'NONE') {
  return {
    photoId: PHOTO_ID,
    expectedCreatedAt: CREATED_AT,
    attemptId: ATTEMPT_ID,
    exactObjectKey: objectKey(),
    claimedSourceSha256: SOURCE_SHA256,
    updatedAt: CLAIMED_AT,
    executorReport,
  }
}

function readyCommand(executorReport = 'NONE') {
  return {
    photoId: PHOTO_ID,
    expectedCreatedAt: CREATED_AT,
    attemptCreatedAt: CLAIMED_AT,
    attemptId: ATTEMPT_ID,
    exactObjectKey: objectKey(),
    sourceSha256: SOURCE_SHA256,
    mimeType: 'image/webp',
    byteLength: 1024,
    width: 480,
    height: 320,
    completedAt: COMPLETED_AT,
    updatedAt: COMPLETED_AT,
    executorReport,
  }
}

function failedCommand(executorReport = 'NONE') {
  return {
    photoId: PHOTO_ID,
    expectedCreatedAt: CREATED_AT,
    attemptCreatedAt: CLAIMED_AT,
    attemptId: ATTEMPT_ID,
    exactObjectKey: objectKey(),
    errorCode: 'WORKER_FAILED',
    updatedAt: COMPLETED_AT,
    executorReport,
  }
}

async function trustedEvidence(repository, photoId = PHOTO_ID) {
  try {
    const result = await repository.getCurrentPreviewState(photoId)
    return { evidence: { kind: 'READ_RESULT', result }, result }
  } catch (error) {
    if (error instanceof GalleryAdminPreviewRepositoryError) {
      if (error.kind === 'DATA_INTEGRITY_FAILURE') {
        return { evidence: { kind: 'DATA_INTEGRITY_FAILURE' }, result: null }
      }
      if (error.kind === 'READ_UNAVAILABLE') {
        return { evidence: { kind: 'READ_UNAVAILABLE' }, result: null }
      }
    }
    return { evidence: { kind: 'READ_UNAVAILABLE' }, result: null }
  }
}

function assertDecision(actual, decision) {
  assert.deepEqual(actual, { decision, safeRetry: 'FORBIDDEN' })
}

function assertIdentity(current, expectedStatus, expectedRevision, attempt = true) {
  assert.equal(current.preview.status, expectedStatus)
  assert.equal(current.preview.version, attempt ? 2 : 1)
  assert.equal(current.revision, expectedRevision)
  assert.equal(current.preview.attemptId, attempt ? ATTEMPT_ID : null)
  assert.equal(current.preview.objectKey, attempt ? objectKey() : null)
  assert.equal(current.preview.claimedSourceSha256, attempt ? SOURCE_SHA256 : null)
  assert.equal(current.history?.claimedSourceSha256 ?? null, attempt ? SOURCE_SHA256 : null)
}

test('real SQLite PENDING and PROCESSING states flow through B4B into B4C', async (context) => {
  const value = await fixture(); context.after(() => value.database.close())
  initialize(value.database)
  let read = await trustedEvidence(value.repository)
  assert.strictEqual(read.evidence.result.current, read.result.current)
  assertIdentity(read.result.current, 'PENDING', 0, false)
  assertDecision(reconciliation.classifyInitializePending(initializeCommand(), read.evidence),
    'CONFIRMED_COMMITTED')

  assert.equal(claim(value.database).changes, 1)
  read = await trustedEvidence(value.repository)
  assertIdentity(read.result.current, 'PROCESSING', 1)
  assert.equal(read.result.current.history.createdAt, CLAIMED_AT)
  assertDecision(reconciliation.classifyClaimProcessing(claimCommand(), read.evidence),
    'CONFIRMED_COMMITTED')
})

test('real SQLite READY and FAILED completions are classified from Repository evidence', async (context) => {
  for (const terminal of ['READY', 'FAILED']) {
    const value = await fixture(); context.after(() => value.database.close())
    initialize(value.database)
    claim(value.database)
    if (terminal === 'READY') completeReady(value.database)
    else completeFailed(value.database)
    const { evidence, result } = await trustedEvidence(value.repository)
    assertIdentity(result.current, terminal, 2)
    if (terminal === 'READY') {
      assert.equal(result.current.preview.sourceSha256, SOURCE_SHA256)
      assert.equal(result.current.history.sourceSha256, SOURCE_SHA256)
      assertDecision(reconciliation.classifyCompleteReady(readyCommand(), evidence),
        'CONFIRMED_COMMITTED')
    } else {
      assertDecision(reconciliation.classifyCompleteFailed(failedCommand(), evidence),
        'CONFIRMED_COMMITTED')
    }
  }
})

test('all four real RETIRED origins preserve identity and classify retirement exactly', async (context) => {
  const cases = [
    ['PENDING', 0, false],
    ['PROCESSING', 1, true],
    ['READY', 2, true],
    ['FAILED', 2, true],
  ]
  for (const [origin, revision, attempt] of cases) {
    const value = await fixture(); context.after(() => value.database.close())
    initialize(value.database)
    if (origin !== 'PENDING') claim(value.database)
    if (origin === 'READY') completeReady(value.database)
    if (origin === 'FAILED') completeFailed(value.database)
    const before = await trustedEvidence(value.repository)
    assertIdentity(before.result.current, origin, revision, attempt)
    assert.equal(retire(value.database, origin, revision).changes, 1)
    const after = await trustedEvidence(value.repository)
    assertIdentity(after.result.current, 'RETIRED', revision + 1, attempt)
    assertDecision(reconciliation.classifyRetirePreview({
      photoId: PHOTO_ID, expected: before.result.current, updatedAt: RETIRED_AT,
    }, after.evidence), 'CONFIRMED_COMMITTED')
    if (origin === 'PROCESSING') {
      assert.equal(after.result.current.history.photoId, PHOTO_ID)
      assert.equal(after.result.current.history.attemptId, ATTEMPT_ID)
      assert.equal(after.result.current.history.exactObjectKey, objectKey())
      assert.equal(after.result.current.history.version, 2)
      assert.equal(after.result.current.history.claimedSourceSha256, SOURCE_SHA256)
      assert.equal(after.result.current.history.createdAt, claimCommand().updatedAt)
      assertDecision(reconciliation.classifyClaimProcessing(claimCommand(), after.evidence),
        'CONFIRMED_COMMITTED')
    }
    if (origin === 'READY') {
      assertDecision(reconciliation.classifyCompleteReady(readyCommand(), after.evidence),
        'STILL_AMBIGUOUS')
    }
    if (origin === 'FAILED') {
      assertDecision(reconciliation.classifyCompleteFailed(failedCommand(), after.evidence),
        'STILL_AMBIGUOUS')
    }
  }
})

test('claimed SHA mismatch is rejected by SQLite and cannot confirm a competing claim', async (context) => {
  const value = await fixture(); context.after(() => value.database.close())
  initialize(value.database)
  assert.throws(() => claim(value.database, { claimedSourceSha256: OTHER_SHA256 }),
    /claimed source|constraint/i)
  let read = await trustedEvidence(value.repository)
  assertIdentity(read.result.current, 'PENDING', 0, false)
  assertDecision(reconciliation.classifyClaimProcessing(claimCommand(), read.evidence),
    'STILL_AMBIGUOUS')

  assert.equal(claim(value.database, { attemptId: OTHER_ATTEMPT_ID }).changes, 1)
  read = await trustedEvidence(value.repository)
  assert.equal(read.result.current.preview.attemptId, OTHER_ATTEMPT_ID)
  assertDecision(reconciliation.classifyClaimProcessing(claimCommand(), read.evidence),
    'CONFIRMED_NOT_COMMITTED')
})

test('COMMIT_THEN_THROW claim and READY use authoritative Repository read-back', async (context) => {
  const value = await fixture(); context.after(() => value.database.close())
  initialize(value.database)
  let thrown = false
  try {
    claim(value.database)
    throw new Error('simulated response failure after claim commit')
  } catch {
    thrown = true
  }
  assert.equal(thrown, true)
  let read = await trustedEvidence(value.repository)
  assertDecision(reconciliation.classifyClaimProcessing(
    claimCommand('COMMIT_THEN_THROW_REPORTED'), read.evidence), 'CONFIRMED_COMMITTED')

  try {
    completeReady(value.database)
    throw new Error('simulated response failure after READY commit')
  } catch {
    thrown = true
  }
  read = await trustedEvidence(value.repository)
  assertDecision(reconciliation.classifyCompleteReady(
    readyCommand('COMMIT_THEN_THROW_REPORTED'), read.evidence), 'CONFIRMED_COMMITTED')
})

test('CAS zero-row classification depends only on exact read-back evidence', async (context) => {
  const same = await fixture(); context.after(() => same.database.close())
  initialize(same.database)
  claim(same.database)
  assert.equal(claim(same.database).changes, 0)
  let read = await trustedEvidence(same.repository)
  assertDecision(reconciliation.classifyClaimProcessing(
    claimCommand('CAS_ZERO_ROW_REPORTED'), read.evidence), 'CONFIRMED_COMMITTED')

  const competing = await fixture(); context.after(() => competing.database.close())
  initialize(competing.database)
  claim(competing.database, { attemptId: OTHER_ATTEMPT_ID })
  assert.equal(claim(competing.database).changes, 0)
  read = await trustedEvidence(competing.repository)
  assertDecision(reconciliation.classifyClaimProcessing(
    claimCommand('CAS_ZERO_ROW_REPORTED'), read.evidence), 'CONFIRMED_NOT_COMMITTED')

  const pending = await fixture(); context.after(() => pending.database.close())
  initialize(pending.database)
  read = await trustedEvidence(pending.repository)
  assertDecision(reconciliation.classifyClaimProcessing(
    claimCommand('CAS_ZERO_ROW_REPORTED'), read.evidence), 'STILL_AMBIGUOUS')
})

test('read failures and malformed Repository rows fail closed through the adapter', async (context) => {
  const unavailable = await fixture(); context.after(() => unavailable.database.close())
  initialize(unavailable.database)
  unavailable.d1.failure = new Error('simulated D1 read failure')
  let read = await trustedEvidence(unavailable.repository)
  assert.deepEqual(read.evidence, { kind: 'READ_UNAVAILABLE' })
  assertDecision(reconciliation.classifyInitializePending(initializeCommand(), read.evidence),
    'STILL_AMBIGUOUS')

  const malformed = await fixture(); context.after(() => malformed.database.close())
  initialize(malformed.database)
  malformed.d1.transform = (row) => ({ ...row, current_revision: 99 })
  read = await trustedEvidence(malformed.repository)
  assert.deepEqual(read.evidence, { kind: 'DATA_INTEGRITY_FAILURE' })
  assertDecision(reconciliation.classifyInitializePending(initializeCommand(), read.evidence),
    'DATA_INTEGRITY_FAILURE')
})

test('Photo status changes remain reconcilable but hide READY from the Admin reader', async (context) => {
  for (const status of ['approved', 'rejected']) {
    const value = await fixture(); context.after(() => value.database.close())
    initialize(value.database)
    claim(value.database)
    completeReady(value.database)
    if (status === 'approved') {
      value.database.prepare(`UPDATE gallery_photos
        SET status = 'approved', updated_at = ? WHERE id = ?`)
        .run(RETIRED_AT, PHOTO_ID)
    } else {
      value.database.prepare(`UPDATE gallery_photos
        SET status = 'rejected', rejected_at = ?, purge_after = ?, updated_at = ? WHERE id = ?`)
        .run(RETIRED_AT, '2026-11-24T00:00:00.000Z', RETIRED_AT, PHOTO_ID)
    }
    const read = await trustedEvidence(value.repository)
    assert.equal(read.result.photoStatus, status)
    assertDecision(reconciliation.classifyCompleteReady(readyCommand(), read.evidence),
      'CONFIRMED_COMMITTED')
    assert.deepEqual(await value.repository.getReadyPreviewForAdmin(PHOTO_ID), {
      kind: 'NOT_FOUND_OR_NOT_ELIGIBLE',
    })
  }
})

test('integration Repository reads remain SELECT-only with no R2 or original fallback', async (context) => {
  const value = await fixture(); context.after(() => value.database.close())
  initialize(value.database)
  claim(value.database)
  completeReady(value.database)
  await trustedEvidence(value.repository)
  const ready = await value.repository.getReadyPreviewForAdmin(PHOTO_ID)
  assert.equal(ready.kind, 'FOUND')
  assert.equal('originalObjectKey' in ready, false)
  assert.equal('originalSha256' in ready, false)
  assert.equal('url' in ready, false)
  assert.ok(value.d1.preparedSql.length > 0)
  for (const sql of value.d1.preparedSql) {
    assert.match(sql, /^\s*SELECT\b/iu)
    assert.doesNotMatch(sql, /SELECT\s+\*/iu)
    assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/iu)
  }
})
