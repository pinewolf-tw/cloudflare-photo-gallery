import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import {
  GALLERY_ADMIN_PREVIEW_AUDITED_READY_RUNTIME_STATUS,
  GALLERY_ADMIN_PREVIEW_AUDITED_READY_SQL,
  GalleryAdminPreviewAuditedReadyWriter,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewAuditedReadyWriter.ts'
import { GALLERY_ADMIN_PREVIEW_AUDIT_RECONCILIATION_SQL } from '../gallery-preview/functions/_lib/galleryAdminPreviewAuditReconciliationReader.ts'
import { createGalleryAdminPreviewSealedProcessor } from '../gallery-preview/functions/_lib/galleryAdminPreviewSealedProcessor.ts'
import { createGalleryAdminPreviewSealedPublisher } from '../gallery-preview/functions/_lib/galleryAdminPreviewSealedPublisher.ts'

const SUBMISSION = 'submission_723e4567-e89b-42d3-a456-426614174000'
const PHOTO = 'photo_723e4567-e89b-42d3-a456-426614174001'
const OTHER_PHOTO = 'photo_723e4567-e89b-42d3-a456-426614174002'
const ATTEMPT = 'attempt_723e4567-e89b-42d3-a456-426614174003'
const CREATED = '2026-10-27T04:00:00.000Z'
const CLAIMED = '2026-10-27T04:01:00.000Z'
const READY = '2026-10-27T04:02:00.000Z'
const SOURCE_SHA = 'a'.repeat(64)
const THUMB_SHA = 'b'.repeat(64)
const KEY = `admin-preview/${PHOTO}/v2/${ATTEMPT}/preview.webp`
const EVENT = 'audit_723e4567-e89b-42d3-a456-426614174010'
const MUTATION = 'mutation_723e4567-e89b-42d3-a456-426614174040'
const REQUEST = 'request_723e4567-e89b-42d3-a456-426614174070'
const MIGRATIONS = [
  '0001_gallery.sql', '0002_gallery_business_idempotency.sql',
  '0003_gallery_admin_preview_derivatives.sql', '0004_gallery_admin_preview_claimed_source.sql',
  '0005_gallery_admin_preview_audit_preparation.sql',
]

function publication(overrides = {}) {
  return {
    outcome: 'PUT_CONFIRMED', confirmationPath: 'PUT_RESPONSE_AND_EXACT_READBACK',
    effectConfirmed: true, photoId: PHOTO, version: 2, revision: 1,
    attemptId: ATTEMPT, exactObjectKey: KEY, photographerName: 'Photographer',
    thumbnailSha256: THUMB_SHA,
    thumbnail: { bytes: new ArrayBuffer(1024), byteLength: 1024, mimeType: 'image/webp', width: 480, height: 320 },
    finalSession: {
      revision: 1,
      source: { photoId: PHOTO, photoStatus: 'pending', originalObjectKey: `originals/${PHOTO}.jpg`,
        originalSha256: SOURCE_SHA, originalMimeType: 'image/jpeg' },
      claim: { photoId: PHOTO, expectedCreatedAt: CREATED, attemptId: ATTEMPT,
        exactObjectKey: KEY, claimedSourceSha256: SOURCE_SHA, updatedAt: CLAIMED },
    },
    ...overrides,
  }
}

function publisher(record = publication()) {
  const records = new WeakMap()
  const capability = Object.freeze({ kind: 'SEALED_ADMIN_PREVIEW_PUBLICATION_CAPABILITY' })
  records.set(capability, record)
  return {
    capability,
    publisher: Object.freeze({
      verify(value) { return typeof value === 'object' && value !== null && records.has(value) },
      read(value) {
        const found = records.get(value)
        if (!found) throw new TypeError('untrusted')
        return found
      },
    }),
  }
}

function database(sourceSha = SOURCE_SHA) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON')
  for (const migration of MIGRATIONS) {
    sqlite.exec(readFileSync(new URL(`../migrations/gallery/${migration}`, import.meta.url), 'utf8'))
  }
  sqlite.prepare(`INSERT INTO gallery_submissions (
    id, source, status, draft_expires_at, expected_photo_count, created_at
  ) VALUES (?, 'admin', 'pending', ?, 1, ?)`).run(SUBMISSION, '2026-10-28T04:00:00.000Z', CREATED)
  sqlite.prepare(`INSERT INTO gallery_photos (
    id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
    photographer_name, original_object_key, original_sha256, original_mime_type,
    original_bytes, created_at, updated_at
  ) VALUES (?, ?, 'pending', 0, 'upload-1', '2026-10-27', 'Photographer', ?, ?,
    'image/jpeg', 1024, ?, ?)`).run(PHOTO, SUBMISSION, `originals/${PHOTO}.jpg`, sourceSha, CREATED, CREATED)
  sqlite.prepare(`INSERT INTO gallery_admin_preview_derivatives (
    photo_id, version, status, revision, created_at, updated_at,
    last_audit_event_id, last_actor_type, last_request_id, last_audit_action, last_mutation_id
  ) VALUES (?, 1, 'PENDING', 0, ?, ?, ?, 'system', ?, 'preview.initialized', ?)`)
    .run(PHOTO, CREATED, CREATED,
      'audit_723e4567-e89b-42d3-a456-426614174008',
      'request_723e4567-e89b-42d3-a456-426614174068',
      'mutation_723e4567-e89b-42d3-a456-426614174038')
  sqlite.prepare(`UPDATE gallery_admin_preview_derivatives SET
    status='PROCESSING', version=2, attempt_id=?, object_key=?, claimed_source_sha256=?,
    revision=1, updated_at=?, last_audit_event_id=?, last_actor_type='system',
    last_actor_id=NULL, last_request_id=?, last_audit_action='preview.processing_claimed',
    last_mutation_id=? WHERE photo_id=?`).run(
    ATTEMPT, KEY, sourceSha, CLAIMED,
    'audit_723e4567-e89b-42d3-a456-426614174009',
    'request_723e4567-e89b-42d3-a456-426614174069',
    'mutation_723e4567-e89b-42d3-a456-426614174039', PHOTO)
  return sqlite
}

function d1(sqlite, hooks = {}) {
  return {
    prepare(sql) {
      hooks.prepares = (hooks.prepares ?? 0) + 1
      if (hooks.throwPrepare && sql === GALLERY_ADMIN_PREVIEW_AUDITED_READY_SQL) throw new Error('prepare')
      return {
        bind(...values) {
          if (hooks.throwBind && sql === GALLERY_ADMIN_PREVIEW_AUDITED_READY_SQL) throw new Error('bind')
          return {
            async run() {
              hooks.dispatches = (hooks.dispatches ?? 0) + 1
              hooks.beforeRun?.(sqlite)
              if (hooks.throwRun) throw new Error('run')
              const result = sqlite.prepare(sql).run(...values)
              if (hooks.commitThenThrow) throw new Error('commit then throw')
              return hooks.runResult?.(result) ?? { meta: { changes: Number(result.changes) } }
            },
            async first() {
              if (sql === GALLERY_ADMIN_PREVIEW_AUDIT_RECONCILIATION_SQL) {
                hooks.reads = (hooks.reads ?? 0) + 1
                hooks.beforeReconciliationRead?.(sqlite, hooks.reads)
                if (hooks.throwPreRead && hooks.reads === 1) throw new Error('pre-read')
                if (hooks.throwPostRead && hooks.reads === 2) throw new Error('post-read')
              }
              const row = sqlite.prepare(sql).get(...values) ?? null
              return hooks.transform?.(sql, row, hooks.reads ?? 0) ?? row
            },
          }
        },
      }
    },
  }
}

function fixture({ record = publication(), hooks = {}, dependencyOverrides = {} } = {}) {
  const sqlite = database()
  const sealed = publisher(record)
  const writer = new GalleryAdminPreviewAuditedReadyWriter({
    database: d1(sqlite, hooks), publisher: sealed.publisher, now: () => READY,
    createEventId: () => EVENT, createMutationId: () => MUTATION,
    createRequestId: () => REQUEST, ...dependencyOverrides,
  })
  return { sqlite, hooks, writer, ...sealed }
}

function snapshot(sqlite) {
  return {
    current: sqlite.prepare('SELECT * FROM gallery_admin_preview_derivatives').all(),
    history: sqlite.prepare('SELECT * FROM gallery_admin_preview_attempts').all(),
    audit: sqlite.prepare('SELECT * FROM gallery_audit_log ORDER BY created_at, id').all(),
  }
}

test('local-only writer exposes ready only and fixed SQL uses six fencing fields without direct inserts', () => {
  assert.equal(GALLERY_ADMIN_PREVIEW_AUDITED_READY_RUNTIME_STATUS, 'LOCAL_ONLY_NOT_AUTHORIZED_FOR_RUNTIME')
  assert.deepEqual(Object.getOwnPropertyNames(GalleryAdminPreviewAuditedReadyWriter.prototype),
    ['constructor', 'ready', 'completeOnce'])
  assert.doesNotMatch(GALLERY_ADMIN_PREVIEW_AUDITED_READY_SQL, /INSERT\s+INTO/iu)
  for (const field of ['last_audit_event_id', 'last_actor_type', 'last_actor_id',
    'last_request_id', 'last_audit_action', 'last_mutation_id']) {
    assert.match(GALLERY_ADMIN_PREVIEW_AUDITED_READY_SQL, new RegExp(field))
  }
})

test('valid sealed capability atomically commits Current History and Audit', async (context) => {
  const value = fixture(); context.after(() => value.sqlite.close())
  const result = await value.writer.ready(value.capability)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ONE_ROW')
  assert.equal(result.reconciliation.outcome, 'CONFIRMED_COMMITTED')
  assert.equal(result.confirmedCommitted, true)
  assert.equal(result.safeRetry, 'FORBIDDEN'); assert.equal(result.cleanupAllowed, false)
  const current = value.sqlite.prepare('SELECT * FROM gallery_admin_preview_derivatives').get()
  const history = value.sqlite.prepare('SELECT * FROM gallery_admin_preview_attempts').get()
  const audit = value.sqlite.prepare("SELECT * FROM gallery_audit_log WHERE action='preview.ready'").get()
  assert.deepEqual({ status: current.status, revision: current.revision, source: current.source_sha256,
    event: current.last_audit_event_id, actor: current.last_actor_type, actorId: current.last_actor_id,
    request: current.last_request_id, action: current.last_audit_action, mutation: current.last_mutation_id },
  { status: 'READY', revision: 2, source: SOURCE_SHA, event: EVENT, actor: 'system', actorId: null,
    request: REQUEST, action: 'preview.ready', mutation: MUTATION })
  assert.deepEqual({ status: history.attempt_status, put: history.put_outcome, source: history.source_sha256 },
    { status: 'READY', put: 'STORED', source: SOURCE_SHA })
  assert.equal(audit.id, EVENT); assert.equal(audit.actor_type, 'system'); assert.equal(audit.actor_id, null)
})

test('formal Sealed Processor and Publisher integrate while forged and cross-instance capabilities fail', async (context) => {
  const formal = await formalPublication()
  const sqlite = database(formal.sourceSha); context.after(() => sqlite.close())
  const hooks = {}
  const writer = new GalleryAdminPreviewAuditedReadyWriter({
    database: d1(sqlite, hooks), publisher: formal.publisher, now: () => READY,
    createEventId: () => EVENT, createMutationId: () => MUTATION, createRequestId: () => REQUEST,
  })
  const promise = writer.ready(formal.capability)
  assert.equal(writer.ready(formal.capability), promise)
  assert.equal((await promise).confirmedCommitted, true)
  assert.equal(hooks.dispatches, 1)
  for (const candidate of [{}, { ...formal.capability }, structuredClone(formal.capability),
    new Proxy(formal.capability, {}), formal.otherCapability]) {
    assert.equal((await writer.ready(candidate)).confirmedCommitted, false)
  }
  assert.equal(hooks.dispatches, 1)
  assert.equal(formal.bucketDeletes, 0)
})

test('forged copied proxied and cross-instance capabilities fail before identities reads and dispatch', async (context) => {
  const value = fixture(); context.after(() => value.sqlite.close())
  let identities = 0
  const other = publisher()
  const writer = new GalleryAdminPreviewAuditedReadyWriter({
    database: d1(value.sqlite, value.hooks), publisher: other.publisher, now: () => READY,
    createEventId: () => { identities++; return EVENT }, createMutationId: () => { identities++; return MUTATION },
    createRequestId: () => { identities++; return REQUEST },
  })
  for (const candidate of [{}, { ...value.capability }, structuredClone(value.capability),
    new Proxy(value.capability, {}), value.capability]) {
    assert.equal((await writer.ready(candidate)).confirmedCommitted, false)
  }
  assert.equal(identities, 0); assert.equal(value.hooks.dispatches ?? 0, 0); assert.equal(value.hooks.reads ?? 0, 0)
})

test('concurrent calls and replay share one memoized Promise and one dispatch', async (context) => {
  const value = fixture(); context.after(() => value.sqlite.close())
  const first = value.writer.ready(value.capability)
  const second = value.writer.ready(value.capability)
  assert.equal(first, second)
  const initial = await first
  assert.equal(await value.writer.ready(value.capability), initial)
  assert.equal(value.hooks.dispatches, 1)
})

for (const stage of ['verify', 'read', 'clock', 'eventId', 'mutationId', 'requestId', 'preRead']) {
  test(`synchronous ${stage} reentrancy shares the registered Promise and dispatches once`, async (context) => {
    const sqlite = database(); context.after(() => sqlite.close())
    const sealed = publisher()
    const hooks = {}
    let writer
    let reentrantPromise
    let triggered = false
    let identityCount = 0
    const reenter = () => {
      if (!triggered) {
        triggered = true
        reentrantPromise = writer.ready(sealed.capability)
      }
    }
    const wrappedPublisher = {
      verify(value) {
        if (stage === 'verify') reenter()
        return sealed.publisher.verify(value)
      },
      read(value) {
        if (stage === 'read') reenter()
        return sealed.publisher.read(value)
      },
    }
    if (stage === 'preRead') hooks.beforeReconciliationRead = (_db, reads) => {
      if (reads === 1) reenter()
    }
    writer = new GalleryAdminPreviewAuditedReadyWriter({
      database: d1(sqlite, hooks), publisher: wrappedPublisher,
      now: () => { if (stage === 'clock') reenter(); return READY },
      createEventId: () => { identityCount++; if (stage === 'eventId') reenter(); return EVENT },
      createMutationId: () => { identityCount++; if (stage === 'mutationId') reenter(); return MUTATION },
      createRequestId: () => { identityCount++; if (stage === 'requestId') reenter(); return REQUEST },
    })
    const outerPromise = writer.ready(sealed.capability)
    const result = await outerPromise
    assert.equal(reentrantPromise, outerPromise)
    assert.equal(result.confirmedCommitted, true)
    assert.equal(identityCount, 3)
    assert.equal(hooks.reads, 2)
    assert.equal(hooks.dispatches, 1)
    assert.equal((await writer.ready(sealed.capability)), result)
    assert.equal(result.safeRetry, 'FORBIDDEN'); assert.equal(result.cleanupAllowed, false)
  })
}

test('failed operation remains memoized and never regenerates identities', async (context) => {
  let identities = 0
  const hooks = { throwRun: true }
  const value = fixture({ hooks, dependencyOverrides: {
    createEventId: () => { identities++; return EVENT },
    createMutationId: () => { identities++; return MUTATION },
    createRequestId: () => { identities++; return REQUEST },
  } }); context.after(() => value.sqlite.close())
  const firstPromise = value.writer.ready(value.capability)
  const secondPromise = value.writer.ready(value.capability)
  assert.equal(firstPromise, secondPromise)
  const first = await firstPromise
  const second = await value.writer.ready(value.capability)
  assert.equal(first, second); assert.equal(hooks.dispatches, 1); assert.equal(identities, 3)
})

for (const [name, alter] of [
  ['missing Current', (db) => db.exec('DROP TRIGGER gallery_admin_preview_delete_disabled; DELETE FROM gallery_admin_preview_derivatives')],
  ['wrong Current status', (db) => db.prepare("UPDATE gallery_admin_preview_derivatives SET status='FAILED', error_code='PROCESSING_FAILED', revision=2, updated_at=? WHERE photo_id=?").run(READY, PHOTO)],
]) test(`${name} fails closed without READY dispatch`, async (context) => {
  const value = fixture(); context.after(() => value.sqlite.close()); alter(value.sqlite)
  const before = snapshot(value.sqlite)
  const result = await value.writer.ready(value.capability)
  assert.equal(result.confirmedCommitted, false); assert.equal(value.hooks.dispatches ?? 0, 0)
  assert.deepEqual(snapshot(value.sqlite), before)
})

test('Photo status race reaches fixed CAS and produces zero rows without READY side effects', async (context) => {
  const value = fixture(); context.after(() => value.sqlite.close())
  value.sqlite.prepare("UPDATE gallery_photos SET status='approved' WHERE id=?").run(PHOTO)
  const before = snapshot(value.sqlite)
  const result = await value.writer.ready(value.capability)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ZERO_ROWS')
  assert.equal(result.confirmedCommitted, false); assert.equal(value.hooks.dispatches, 1)
  assert.deepEqual(snapshot(value.sqlite), before)
})

for (const [name, record] of [
  ['cross-photo', publication({ photoId: OTHER_PHOTO })],
  ['cross-attempt', publication({ attemptId: 'attempt_723e4567-e89b-42d3-a456-426614174004' })],
  ['object key mismatch', publication({ exactObjectKey: `admin-preview/${PHOTO}/v2/attempt_723e4567-e89b-42d3-a456-426614174004/preview.webp` })],
  ['source SHA mismatch', publication({ finalSession: { ...publication().finalSession,
    source: { ...publication().finalSession.source, originalSha256: 'c'.repeat(64) } } })],
  ['invalid metadata', publication({ thumbnail: { ...publication().thumbnail, width: 481 } })],
]) test(`${name} publication evidence is rejected before dispatch`, async (context) => {
  const value = fixture({ record }); context.after(() => value.sqlite.close())
  assert.equal((await value.writer.ready(value.capability)).dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
  assert.equal(value.hooks.dispatches ?? 0, 0)
})

test('hostile publication descriptors fail closed before dispatch without invoking accessors', async (context) => {
  let getterCalls = 0
  const getter = publication()
  Object.defineProperty(getter, 'outcome', { enumerable: true, get() { getterCalls++; throw new Error('secret') } })
  const setter = publication()
  Object.defineProperty(setter, 'outcome', { enumerable: true, set() { throw new Error('secret') } })
  const altered = publication(); Object.setPrototypeOf(altered, { hostile: true })
  const nested = publication(); Object.setPrototypeOf(nested.thumbnail, { hostile: true })
  const extra = { ...publication(), unexpected: true }
  const malformedTimestamp = publication({ finalSession: { ...publication().finalSession,
    claim: { ...publication().finalSession.claim, updatedAt: '2026-10-27 04:01:00' } } })
  const throwingProxy = new Proxy(publication(), { ownKeys() { throw new Error('secret') } })
  for (const record of [getter, setter, altered, nested, extra, malformedTimestamp, throwingProxy]) {
    const value = fixture({ record }); context.after(() => value.sqlite.close())
    assert.equal((await value.writer.ready(value.capability)).confirmedCommitted, false)
    assert.equal(value.hooks.dispatches ?? 0, 0)
  }
  assert.equal(getterCalls, 0)
})

test('mutable publication evidence is snapshotted before authoritative pre-read', async (context) => {
  const record = publication()
  const hooks = { beforeReconciliationRead(_db, reads) {
    if (reads === 1) {
      record.exactObjectKey = 'attacker/key'
      record.finalSession.source.originalSha256 = 'f'.repeat(64)
      record.thumbnail.width = 1
    }
  } }
  const value = fixture({ record, hooks }); context.after(() => value.sqlite.close())
  const result = await value.writer.ready(value.capability)
  assert.equal(result.confirmedCommitted, true)
  assert.equal(value.hooks.dispatches, 1)
})

for (const [name, sql] of [
  ['Audit Trigger ABORT', `CREATE TRIGGER test_ready_audit_abort BEFORE INSERT ON gallery_audit_log
    WHEN NEW.action='preview.ready' BEGIN SELECT RAISE(ABORT, 'audit'); END`],
  ['History Trigger ABORT', `CREATE TRIGGER test_ready_history_abort BEFORE UPDATE ON gallery_admin_preview_attempts
    WHEN NEW.attempt_status='READY' BEGIN SELECT RAISE(ABORT, 'history'); END`],
]) test(`${name} rolls back Current History and Audit atomically`, async (context) => {
  const value = fixture(); context.after(() => value.sqlite.close()); value.sqlite.exec(sql)
  const before = snapshot(value.sqlite)
  const result = await value.writer.ready(value.capability)
  assert.equal(result.confirmedCommitted, false); assert.deepEqual(snapshot(value.sqlite), before)
  assert.equal(value.hooks.dispatches, 1)
})

test('duplicate event and mutation identities abort without replacing evidence', async (context) => {
  for (const [column, identity] of [['id', EVENT], ['idempotency_key', MUTATION]]) {
    const value = fixture(); context.after(() => value.sqlite.close())
    value.sqlite.prepare(`INSERT INTO gallery_audit_log (
      id, actor_type, action, photo_id, request_id, idempotency_key, details_json, created_at
    ) VALUES (?, 'system', 'preview.initialized', ?, ?, ?, ?, ?)`).run(
      column === 'id' ? identity : 'audit_723e4567-e89b-42d3-a456-426614174011',
      PHOTO, 'request_723e4567-e89b-42d3-a456-426614174071',
      column === 'idempotency_key' ? identity : 'mutation_723e4567-e89b-42d3-a456-426614174041',
      JSON.stringify({ attemptId: null, beforeStatus: null, afterStatus: 'PENDING', version: 1,
        revision: 0, mutationId: column === 'idempotency_key' ? identity : 'mutation_723e4567-e89b-42d3-a456-426614174041' }), CREATED)
    const before = snapshot(value.sqlite)
    assert.equal((await value.writer.ready(value.capability)).confirmedCommitted, false)
    assert.deepEqual(snapshot(value.sqlite), before)
  }
})

test('commit-then-throw confirms only through a fresh authoritative read', async (context) => {
  const value = fixture({ hooks: { commitThenThrow: true } }); context.after(() => value.sqlite.close())
  const firstPromise = value.writer.ready(value.capability)
  const secondPromise = value.writer.ready(value.capability)
  assert.equal(firstPromise, secondPromise)
  const result = await firstPromise
  assert.equal(result.dispatchOutcome, 'OUTCOME_UNKNOWN')
  assert.equal(result.reconciliation.outcome, 'CONFIRMED_COMMITTED')
  assert.equal(result.confirmedCommitted, true); assert.equal(value.hooks.reads, 2)
  assert.equal(await value.writer.ready(value.capability), result)
  assert.equal(value.hooks.dispatches, 1)
})

test('prepare and bind failures are definitely not dispatched and remain memoized', async (context) => {
  for (const hook of ['throwPrepare', 'throwBind']) {
    const value = fixture({ hooks: { [hook]: true } }); context.after(() => value.sqlite.close())
    const first = await value.writer.ready(value.capability)
    assert.equal(first.dispatchOutcome, 'NOT_DISPATCHED'); assert.equal(first.confirmedCommitted, false)
    assert.equal(await value.writer.ready(value.capability), first); assert.equal(value.hooks.dispatches ?? 0, 0)
  }
})

test('reader unavailable and malformed evidence never produce false confirmation', async (context) => {
  for (const hooks of [{ throwPreRead: true }, { throwPostRead: true }, {
    transform(sql, row, reads) {
      return sql === GALLERY_ADMIN_PREVIEW_AUDIT_RECONCILIATION_SQL && reads === 2
        ? { ...row, current_count: 2 } : row
    },
  }]) {
    const value = fixture({ hooks }); context.after(() => value.sqlite.close())
    assert.equal((await value.writer.ready(value.capability)).confirmedCommitted, false)
  }
})

test('concurrent mutation yields CAS zero with no READY Audit side effect', async (context) => {
  const hooks = { beforeRun(db) {
    db.prepare("UPDATE gallery_photos SET status='approved' WHERE id=?").run(PHOTO)
  } }
  const value = fixture({ hooks }); context.after(() => value.sqlite.close())
  const result = await value.writer.ready(value.capability)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ZERO_ROWS')
  assert.equal(result.confirmedCommitted, false)
  assert.equal(value.sqlite.prepare("SELECT count(*) count FROM gallery_audit_log WHERE action='preview.ready'").get().count, 0)
})

test('valid audited descendant preserves READY confirmation through the chain', async (context) => {
  const hooks = { beforeReconciliationRead(db, reads) {
    if (reads === 2) db.prepare(`UPDATE gallery_admin_preview_derivatives SET
      status='RETIRED', revision=3, updated_at='2026-10-27T04:03:00.000Z',
      last_audit_event_id='audit_723e4567-e89b-42d3-a456-426614174011',
      last_actor_type='system', last_actor_id=NULL,
      last_request_id='request_723e4567-e89b-42d3-a456-426614174071',
      last_audit_action='preview.retired',
      last_mutation_id='mutation_723e4567-e89b-42d3-a456-426614174041'
      WHERE photo_id=? AND status='READY'`).run(PHOTO)
  } }
  const value = fixture({ hooks }); context.after(() => value.sqlite.close())
  const result = await value.writer.ready(value.capability)
  assert.equal(result.reconciliation.outcome, 'CONFIRMED_COMMITTED')
  assert.equal(result.confirmedCommitted, true)
})

test('unaudited later transition is stale fencing and never confirms READY', async (context) => {
  const hooks = { beforeReconciliationRead(db, reads) {
    if (reads === 2) db.prepare(`UPDATE gallery_admin_preview_derivatives SET
      status='RETIRED', revision=3, updated_at='2026-10-27T04:03:00.000Z'
      WHERE photo_id=? AND status='READY'`).run(PHOTO)
  } }
  const value = fixture({ hooks }); context.after(() => value.sqlite.close())
  const result = await value.writer.ready(value.capability)
  assert.equal(result.reconciliation.outcome, 'STALE_AUDIT_FENCING')
  assert.equal(result.confirmedCommitted, false)
})

test('all outcomes prohibit retry cleanup delete R2 authority and extra mutation APIs', async (context) => {
  const value = fixture(); context.after(() => value.sqlite.close())
  const result = await value.writer.ready(value.capability)
  assert.equal(result.safeRetry, 'FORBIDDEN'); assert.equal(result.cleanupAllowed, false)
  for (const key of ['retry', 'cleanup', 'delete', 'put', 'publish']) assert.equal(key in value.writer, false)
  assert.equal('r2ReadBackVerified' in result, false)
})

async function formalPublication() {
  const original = webpLossless(600, 800)
  const thumbnail = webpLossless(360, 480)
  const sourceSha = createHash('sha256').update(original).digest('hex')
  const thumbnailSha = createHash('sha256').update(thumbnail).digest('hex')
  const source = {
    photoId: PHOTO, photoStatus: 'pending', originalObjectKey: `originals/${PHOTO}.webp`,
    originalSha256: sourceSha, originalMimeType: 'image/webp',
  }
  const claim = {
    photoId: PHOTO, expectedCreatedAt: CREATED, attemptId: ATTEMPT,
    exactObjectKey: KEY, claimedSourceSha256: sourceSha, updatedAt: CLAIMED,
  }
  const preview = {
    photoId: PHOTO, photoStatus: 'pending', status: 'PROCESSING', version: 2,
    attemptId: ATTEMPT, objectKey: KEY, mimeType: null, byteLength: null,
    width: null, height: null, sourceSha256: null, claimedSourceSha256: sourceSha,
    errorCode: null, createdAt: CREATED, updatedAt: CLAIMED, completedAt: null,
  }
  const context = {
    kind: 'FOUND', photographerName: 'Photographer', preview: { kind: 'FOUND', source,
      current: { revision: 1, preview, history: {
        photoId: PHOTO, version: 2, attemptId: ATTEMPT, exactObjectKey: KEY,
        attemptStatus: 'PROCESSING', sourceSha256: null, claimedSourceSha256: sourceSha,
        putOutcome: 'UNKNOWN', createdAt: CLAIMED, updatedAt: CLAIMED, completedAt: null,
      } } },
  }
  let request = 0
  const processor = createGalleryAdminPreviewSealedProcessor({
    contextReader: { async getPendingPhotoProcessingContext() { return structuredClone(context) } },
    originalReader: { async read() {
      return { kind: 'VALIDATED_PRIVATE_ORIGINAL', source: { ...source }, bytes: bytesBuffer(original) }
    }, verifyFailure() { return false }, readFailure() { throw new TypeError('Untrusted failure.') } },
    imageWorker: {
      async process() {
        return {
          source: { detectedMimeType: 'image/webp', width: 600, height: 800,
            orientation: 1, isAnimated: false, sha256: sourceSha },
          metadataStripped: true,
          watermarkText: '© Photographer | Photo Gallery',
          display: { bytes: bytesBuffer(original), mimeType: 'image/webp', width: 600, height: 800 },
          thumbnail: { bytes: bytesBuffer(thumbnail), mimeType: 'image/webp', width: 360, height: 480 },
        }
      },
      async validate() {
        return { detectedMimeType: 'image/webp', width: 360, height: 480,
          orientation: 1, isAnimated: false, sha256: thumbnailSha }
      },
    },
    nextRequestId: () => `trusted_request_000${++request}`,
  })
  const processingCapability = await processor.process(PHOTO)
  let bucketDeletes = 0
  const makePublisher = () => {
    const objects = new Map()
    const previewBucket = {
      async put(key, bytes) {
        const copy = new Uint8Array(bytes.slice(0)); objects.set(key, copy)
        return { key, size: copy.byteLength }
      },
      async get(key) {
        const stored = objects.get(key)
        return stored ? { key, size: stored.byteLength, httpMetadata: { contentType: 'image/webp' },
          async arrayBuffer() { return bytesBuffer(stored) } } : null
      },
      async delete() { bucketDeletes++ },
    }
    return createGalleryAdminPreviewSealedPublisher({ processor, previewBucket })
  }
  const publisher = makePublisher()
  const otherPublisher = makePublisher()
  return {
    sourceSha, publisher,
    capability: await publisher.publish(processingCapability),
    otherCapability: await otherPublisher.publish(processingCapability),
    get bucketDeletes() { return bucketDeletes },
  }
}

function bytesBuffer(value) {
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
}

function webpLossless(width, height) {
  const w = width - 1; const h = height - 1
  const payload = Uint8Array.of(0x2f, w & 255, ((w >> 8) & 63) | ((h & 3) << 6),
    (h >> 2) & 255, (h >> 10) & 15)
  const chunk = new Uint8Array(8 + payload.length + 1)
  chunk.set(new TextEncoder().encode('VP8L')); chunk[4] = payload.length; chunk.set(payload, 8)
  const result = new Uint8Array(12 + chunk.length)
  result.set(new TextEncoder().encode('RIFF')); result[4] = 4 + chunk.length
  result.set(new TextEncoder().encode('WEBP'), 8); result.set(chunk, 12)
  return result
}
