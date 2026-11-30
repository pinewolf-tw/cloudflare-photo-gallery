import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import {
  GALLERY_ADMIN_PREVIEW_AUDIT_ACTOR_PROVENANCE,
  parseGalleryAdminPreviewAuditActorContext,
  parseGalleryAdminPreviewAuditDescriptor,
  serializeGalleryAdminPreviewAuditDetails,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewAuditContract.ts'

const PHOTO_ID = 'photo_323e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_323e4567-e89b-42d3-a456-426614174002'
const EVENT_ID = 'audit_323e4567-e89b-42d3-a456-426614174003'
const MUTATION_ID = 'mutation_323e4567-e89b-42d3-a456-426614174004'
const REQUEST_ID = 'request_323e4567-e89b-42d3-a456-426614174005'
const OCCURRED_AT = '2026-10-26T02:00:00.000Z'

function descriptor(overrides = {}) {
  return {
    eventId: EVENT_ID,
    actorType: 'system',
    actorId: null,
    action: 'preview.processing_claimed',
    photoId: PHOTO_ID,
    requestId: REQUEST_ID,
    mutationId: MUTATION_ID,
    attemptId: ATTEMPT_ID,
    beforeStatus: 'PENDING',
    afterStatus: 'PROCESSING',
    version: 2,
    revision: 1,
    occurredAt: OCCURRED_AT,
    ...overrides,
  }
}

const validTransitions = [
  ['preview.initialized', null, 'PENDING', 1, 0, null],
  ['preview.processing_claimed', 'PENDING', 'PROCESSING', 2, 1, ATTEMPT_ID],
  ['preview.processing_failed', 'PROCESSING', 'FAILED', 2, 2, ATTEMPT_ID],
  ['preview.ready', 'PROCESSING', 'READY', 2, 2, ATTEMPT_ID],
  ['preview.retired', 'PENDING', 'RETIRED', 1, 1, null],
  ['preview.retired', 'PROCESSING', 'RETIRED', 2, 2, ATTEMPT_ID],
  ['preview.retired', 'READY', 'RETIRED', 2, 3, ATTEMPT_ID],
  ['preview.retired', 'FAILED', 'RETIRED', 2, 3, ATTEMPT_ID],
]

test('all exact action and transition mappings produce immutable descriptors', () => {
  for (const [action, beforeStatus, afterStatus, version, revision, attemptId] of validTransitions) {
    const parsed = parseGalleryAdminPreviewAuditDescriptor(descriptor({
      action, beforeStatus, afterStatus, version, revision, attemptId,
    }))
    assert.equal(parsed.action, action)
    assert.equal(parsed.details.beforeStatus, beforeStatus)
    assert.equal(parsed.details.afterStatus, afterStatus)
    assert.equal(Object.isFrozen(parsed), true)
    assert.equal(Object.isFrozen(parsed.details), true)
  }
})

test('system actors are required except that RETIRE may use a canonical admin actor', () => {
  assert.deepEqual(parseGalleryAdminPreviewAuditActorContext({ actorType: 'system', actorId: null }), {
    actorType: 'system', actorId: null,
    provenance: GALLERY_ADMIN_PREVIEW_AUDIT_ACTOR_PROVENANCE,
  })
  const adminRetire = descriptor({
    action: 'preview.retired', actorType: 'admin', actorId: 'admin@example.com',
    beforeStatus: 'PROCESSING', afterStatus: 'RETIRED', version: 2, revision: 2,
  })
  assert.equal(parseGalleryAdminPreviewAuditDescriptor(adminRetire).actorId, 'admin@example.com')
  assert.throws(() => parseGalleryAdminPreviewAuditDescriptor(descriptor({
    actorType: 'admin', actorId: 'admin@example.com',
  })), TypeError)
})

test('actor parser proves structure only and rejects malformed actor combinations', () => {
  for (const actor of [
    { actorType: 'system', actorId: 'system@example.com' },
    { actorType: 'admin', actorId: null },
    { actorType: 'admin', actorId: 'ADMIN@example.com' },
    { actorType: 'fan', actorId: 'fan@example.com' },
    { actorType: 'system', actorId: null, trusted: true },
  ]) assert.throws(() => parseGalleryAdminPreviewAuditActorContext(actor), TypeError)
})

test('invalid action and transition combinations fail closed', () => {
  for (const overrides of [
    { action: 'photo.processing_started' },
    { action: 'preview.ready', beforeStatus: 'PENDING', afterStatus: 'READY', revision: 2 },
    { action: 'preview.processing_failed', afterStatus: 'READY' },
    { action: 'preview.retired', beforeStatus: 'RETIRED', afterStatus: 'RETIRED', revision: 3 },
    { action: 'preview.initialized', beforeStatus: null, afterStatus: 'PENDING', version: 2, revision: 0, attemptId: null },
  ]) assert.throws(() => parseGalleryAdminPreviewAuditDescriptor(descriptor(overrides)), TypeError)
})

test('missing extra symbol accessor and invalid prototype properties are rejected', () => {
  const missing = descriptor()
  delete missing.requestId
  const accessor = descriptor()
  Object.defineProperty(accessor, 'photoId', { enumerable: true, get() { throw new Error('getter') } })
  for (const candidate of [
    missing,
    { ...descriptor(), extra: true },
    { ...descriptor(), [Symbol('unexpected')]: true },
    accessor,
    Object.assign(Object.create(null), descriptor()),
  ]) assert.throws(() => parseGalleryAdminPreviewAuditDescriptor(candidate), TypeError)
})

test('hostile reflection proxies fail closed without invoking property getters', () => {
  let propertyGets = 0
  const nonThrowing = new Proxy(descriptor(), {
    get(target, key, receiver) { propertyGets += 1; return Reflect.get(target, key, receiver) },
  })
  assert.doesNotThrow(() => parseGalleryAdminPreviewAuditDescriptor(nonThrowing))
  assert.equal(propertyGets, 0)
  for (const candidate of [
    new Proxy(descriptor(), { ownKeys() { throw new Error('reflection') } }),
    new Proxy(descriptor(), { getOwnPropertyDescriptor() { throw new Error('reflection') } }),
    new Proxy(descriptor(), { getPrototypeOf() { throw new Error('reflection') } }),
  ]) assert.throws(() => parseGalleryAdminPreviewAuditDescriptor(candidate), TypeError)
})

test('hostile field coercion callbacks are never invoked', () => {
  let coercions = 0
  const hostileStatus = {
    toString() { coercions += 1; throw new Error('coercion') },
    valueOf() { coercions += 1; throw new Error('coercion') },
  }
  assert.throws(() => parseGalleryAdminPreviewAuditDescriptor(descriptor({
    afterStatus: hostileStatus,
  })), TypeError)
  assert.equal(coercions, 0)
})

test('descriptor snapshot is detached from later caller mutation', () => {
  const input = descriptor()
  const parsed = parseGalleryAdminPreviewAuditDescriptor(input)
  input.photoId = 'photo_423e4567-e89b-42d3-a456-426614174001'
  input.attemptId = 'attempt_423e4567-e89b-42d3-a456-426614174002'
  input.beforeStatus = 'FAILED'
  assert.equal(parsed.photoId, PHOTO_ID)
  assert.equal(parsed.attemptId, ATTEMPT_ID)
  assert.equal(parsed.beforeStatus, 'PENDING')
})

test('invalid event request mutation photo and attempt IDs are rejected', () => {
  for (const overrides of [
    { eventId: 'audit_invalid' },
    { eventId: 'audit_323e4567-e89b-12d3-a456-426614174003' },
    { requestId: 'short' },
    { requestId: 'request with spaces' },
    { mutationId: 'mutation_invalid' },
    { photoId: 'photo_invalid' },
    { attemptId: 'attempt_invalid' },
  ]) assert.throws(() => parseGalleryAdminPreviewAuditDescriptor(descriptor(overrides)), TypeError)
})

test('invalid timestamps versions and revisions are rejected', () => {
  for (const overrides of [
    { occurredAt: '2026-10-26T02:00:00Z' },
    { occurredAt: '2026-02-30T02:00:00.000Z' },
    { version: Number.NaN },
    { version: 2.5 },
    { revision: -1 },
    { revision: Number.POSITIVE_INFINITY },
  ]) assert.throws(() => parseGalleryAdminPreviewAuditDescriptor(descriptor(overrides)), TypeError)
})

test('details serialization is deterministic and contains only fixed safe fields', () => {
  const parsed = parseGalleryAdminPreviewAuditDescriptor(descriptor())
  assert.equal(parsed.detailsJson, JSON.stringify({
    attemptId: ATTEMPT_ID,
    beforeStatus: 'PENDING',
    afterStatus: 'PROCESSING',
    version: 2,
    revision: 1,
    mutationId: MUTATION_ID,
  }))
  assert.equal(serializeGalleryAdminPreviewAuditDetails(parsed.details), parsed.detailsJson)
  for (const forbidden of ['jwt', 'secret', 'objectKey', 'exception', 'bytes']) {
    assert.equal(parsed.detailsJson.includes(forbidden), false)
  }
})

test('arbitrary details metadata and malformed serialization values are rejected', () => {
  assert.throws(() => parseGalleryAdminPreviewAuditDescriptor({
    ...descriptor(), details: { secret: 'value' },
  }), TypeError)
  const valid = parseGalleryAdminPreviewAuditDescriptor(descriptor()).details
  for (const candidate of [
    { ...valid, secret: 'value' },
    { ...valid, version: undefined },
    { ...valid, revision: Number.NaN },
    { ...valid, revision: Number.POSITIVE_INFINITY },
    { ...valid, revision: 1n },
  ]) assert.throws(() => serializeGalleryAdminPreviewAuditDetails(candidate), TypeError)
})

test('contract has no SQL D1 R2 handler route or runtime dependency', async () => {
  const source = await readFile(new URL(
    '../gallery-preview/functions/_lib/galleryAdminPreviewAuditContract.ts',
    import.meta.url,
  ), 'utf8')
  assert.doesNotMatch(source, /\b(?:SELECT|INSERT|UPDATE|DELETE)\b/u)
  assert.doesNotMatch(source, /D1Database|R2Bucket|Request|Response|fetch\s*\(/u)
  assert.doesNotMatch(source, /galleryAdminAccess|wrangler|Cloudflare/u)
})
