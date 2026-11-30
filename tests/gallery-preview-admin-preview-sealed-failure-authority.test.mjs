import assert from 'node:assert/strict'
import test from 'node:test'
import {
  GALLERY_ADMIN_PREVIEW_FAILURE_AUTHORITY_STATUS,
  createGalleryAdminPreviewSealedFailureAuthority,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewSealedFailureAuthority.ts'

const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174003'
const OBJECT_KEY = `admin-preview/${PHOTO_ID}/v2/${ATTEMPT_ID}/preview.webp`
const SHA256 = 'a'.repeat(64)

function record(overrides = {}) {
  return {
    photoId: PHOTO_ID,
    version: 2,
    revision: 1,
    attemptId: ATTEMPT_ID,
    exactObjectKey: OBJECT_KEY,
    claimedSourceSha256: SHA256,
    expectedCreatedAt: '2026-10-25T01:00:00.000Z',
    attemptCreatedAt: '2026-10-25T01:01:00.000Z',
    observedAt: '2026-10-25T01:02:00.000Z',
    failureStage: 'ORIGINAL_READ',
    classification: 'SOURCE_UNAVAILABLE',
    r2PreviewEffect: 'NONE_CONFIRMED',
    ...overrides,
  }
}

test('genuine instance-scoped capability verifies and returns immutable defensive snapshots', () => {
  const authority = createGalleryAdminPreviewSealedFailureAuthority()
  const input = record()
  const capability = authority.issuer.issue(input)
  input.photoId = 'photo_123e4567-e89b-42d3-a456-426614174099'
  const first = authority.verifier.read(capability)
  assert.equal(authority.verifier.verify(capability), true)
  assert.equal(first.photoId, PHOTO_ID)
  assert(Object.isFrozen(capability) && Object.isFrozen(first))
  assert.notEqual(first, authority.verifier.read(capability))
  assert.throws(() => { first.photoId = 'changed' }, TypeError)
  assert.equal(authority.verifier.read(capability).photoId, PHOTO_ID)
})

test('forged copied serialized cloned proxied and cross-instance capabilities are rejected', () => {
  const first = createGalleryAdminPreviewSealedFailureAuthority()
  const second = createGalleryAdminPreviewSealedFailureAuthority()
  const capability = first.issuer.issue(record())
  const candidates = [
    { kind: capability.kind },
    { ...capability },
    JSON.parse(JSON.stringify(capability)),
    typeof structuredClone === 'function' ? structuredClone(capability) : {},
    new Proxy(capability, {}),
    Object.create(capability),
  ]
  for (const candidate of candidates) {
    assert.equal(first.verifier.verify(candidate), false)
    assert.throws(() => first.verifier.read(candidate), TypeError)
  }
  assert.equal(second.verifier.verify(capability), false)
  assert.throws(() => second.verifier.read(capability), TypeError)
})

test('issuer and verifier are distinct frozen least-privilege facets', () => {
  const authority = createGalleryAdminPreviewSealedFailureAuthority()
  assert(Object.isFrozen(authority) && Object.isFrozen(authority.issuer)
    && Object.isFrozen(authority.verifier))
  assert.deepEqual(Object.keys(authority.issuer), ['issue'])
  assert.deepEqual(Object.keys(authority.verifier), ['verify', 'read'])
  assert.equal('issue' in authority.verifier, false)
  assert.equal('verify' in authority.issuer, false)
  assert.equal('read' in authority.issuer, false)
})

test('accepts only reviewed stage and classification combinations', () => {
  const authority = createGalleryAdminPreviewSealedFailureAuthority()
  const accepted = [
    ['ORIGINAL_READ', 'SOURCE_UNAVAILABLE'],
    ['IMAGE_PROCESS', 'WORKER_UNAVAILABLE'],
    ['IMAGE_PROCESS', 'WORKER_REJECTED'],
    ['IMAGE_PROCESS', 'INVALID_WORKER_RESPONSE'],
    ['OUTPUT_VALIDATION', 'INVALID_WORKER_RESPONSE'],
    ['OUTPUT_VALIDATION', 'DECODE_VALIDATION_FAILED'],
  ]
  for (const [failureStage, classification] of accepted) {
    assert(authority.verifier.verify(authority.issuer.issue(record({ failureStage, classification }))))
  }
  for (const [failureStage, classification] of [
    ['ORIGINAL_READ', 'WORKER_REJECTED'],
    ['IMAGE_PROCESS', 'SOURCE_UNAVAILABLE'],
    ['OUTPUT_VALIDATION', 'WORKER_UNAVAILABLE'],
    ['UNKNOWN', 'SOURCE_UNAVAILABLE'],
    ['ORIGINAL_READ', 'INTEGRITY_MISMATCH'],
  ]) assert.throws(() => authority.issuer.issue(record({ failureStage, classification })), TypeError)
})

test('rejects malformed canonical identities SHA timestamps ordering and R2 effect', () => {
  const issue = createGalleryAdminPreviewSealedFailureAuthority().issuer.issue
  for (const overrides of [
    { photoId: 'bad' },
    { attemptId: 'bad' },
    { exactObjectKey: 'admin-preview/other.webp' },
    { claimedSourceSha256: 'A'.repeat(64) },
    { claimedSourceSha256: 'a'.repeat(63) },
    { expectedCreatedAt: 'invalid' },
    { attemptCreatedAt: '2026-10-25T00:59:59.000Z' },
    { observedAt: '2026-10-25T01:00:59.000Z' },
    { version: 1 },
    { revision: 2 },
    { r2PreviewEffect: 'UNKNOWN' },
  ]) assert.throws(() => issue(record(overrides)), TypeError)
})

test('rejects extra missing symbol accessor altered-prototype and hostile Proxy records', () => {
  const issue = createGalleryAdminPreviewSealedFailureAuthority().issuer.issue
  const extra = record({ retryAllowed: true })
  const missing = record(); delete missing.observedAt
  const symbol = record(); symbol[Symbol('hidden')] = true
  const getter = record(); Object.defineProperty(getter, 'photoId', { enumerable: true, get() { throw new Error('must not run') } })
  const setter = record(); Object.defineProperty(setter, 'photoId', { enumerable: true, set() {}, get() { return PHOTO_ID } })
  const altered = Object.assign(Object.create({ inherited: true }), record())
  const hostile = new Proxy(record(), { getPrototypeOf() { throw new Error('hostile') } })
  for (const value of [extra, missing, symbol, getter, setter, altered, hostile]) {
    assert.throws(() => issue(value), TypeError)
  }
})

test('capability grants no retry cleanup delete or runtime authority', () => {
  const authority = createGalleryAdminPreviewSealedFailureAuthority()
  const capability = authority.issuer.issue(record())
  const snapshot = authority.verifier.read(capability)
  for (const forbidden of ['retry', 'cleanup', 'delete', 'put', 'dispatch', 'run', 'fetch']) {
    assert.equal(forbidden in capability, false)
    assert.equal(forbidden in snapshot, false)
    assert.equal(forbidden in authority.verifier, false)
  }
  assert.equal(GALLERY_ADMIN_PREVIEW_FAILURE_AUTHORITY_STATUS,
    'LOCAL_ONLY_STRUCTURAL_AUTHORITY_NOT_PROCESSOR_ATTESTED')
})

test('foundation source has no runtime storage network or integration exposure', async () => {
  const source = await import('node:fs/promises').then((fs) => fs.readFile(
    new URL('../gallery-preview/functions/_lib/galleryAdminPreviewSealedFailureAuthority.ts', import.meta.url),
    'utf8',
  ))
  for (const forbidden of [
    'database.prepare(', 'previewBucket.', '.bind(', '.run(', '.put(', '.delete(', 'fetch(',
    'wrangler', 'CompositionRoot', 'WorkflowCoordinator', 'AuditedFailedWriter',
  ]) assert.equal(source.includes(forbidden), false, forbidden)
})
