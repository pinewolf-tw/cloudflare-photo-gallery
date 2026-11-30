import assert from 'node:assert/strict'
import test from 'node:test'

import { createGalleryAdminPreviewReadyService } from '../gallery-preview/functions/_lib/galleryAdminPreviewReadyService.ts'

function result(outcome = 'READY_CONFIRMED') {
  return Object.freeze({
    outcome,
    readyConfirmed: outcome === 'READY_CONFIRMED',
    safeRetry: 'FORBIDDEN',
    cleanupAllowed: false,
  })
}

function fixture(repositoryResult = result()) {
  const records = new WeakMap()
  const capability = Object.freeze({ kind: 'SEALED_ADMIN_PREVIEW_PUBLICATION_CAPABILITY' })
  const publication = Object.freeze({ trusted: true })
  records.set(capability, publication)
  let reads = 0
  let completes = 0
  let resolveComplete
  const completion = new Promise((resolve) => { resolveComplete = resolve })
  const publisher = Object.freeze({
    verify: (value) => typeof value === 'object' && value !== null && records.has(value),
    read: (value) => { reads++; if (!records.has(value)) throw new TypeError(); return records.get(value) },
  })
  const readyRepository = Object.freeze({
    complete: async (value) => { completes++; assert.equal(value, publication); await completion; return repositoryResult },
  })
  const service = createGalleryAdminPreviewReadyService({ publisher, readyRepository })
  return { capability, publisher, service, resolveComplete, counts: () => ({ reads, completes }) }
}

test('same-instance publication capability authorizes exactly one READY dispatch', async () => {
  const value = fixture()
  const first = value.service.ready(value.capability)
  const second = value.service.ready(value.capability)
  assert.equal(first, second)
  value.resolveComplete()
  assert.deepEqual(await first, result())
  assert.deepEqual(value.counts(), { reads: 1, completes: 1 })
  assert.deepEqual(await value.service.ready(value.capability), result())
  assert.deepEqual(value.counts(), { reads: 1, completes: 1 })
})

test('forged, copied, serialized, proxied, and prototype-derived capabilities never dispatch', async () => {
  const value = fixture()
  for (const candidate of [
    {}, { kind: value.capability.kind }, { ...value.capability },
    JSON.parse(JSON.stringify(value.capability)), Object.create(value.capability), new Proxy(value.capability, {}),
  ]) {
    assert.equal((await value.service.ready(candidate)).outcome, 'NOT_STARTED')
  }
  assert.deepEqual(value.counts(), { reads: 0, completes: 0 })
})

test('cross-instance publication capability is rejected', async () => {
  const first = fixture()
  const second = fixture()
  assert.equal((await second.service.ready(first.capability)).outcome, 'NOT_STARTED')
  assert.deepEqual(second.counts(), { reads: 0, completes: 0 })
})

test('publisher read failure is NOT_STARTED and never reaches repository', async () => {
  const capability = Object.freeze({})
  let completes = 0
  const service = createGalleryAdminPreviewReadyService({
    publisher: { verify: () => true, read: () => { throw new Error('read') } },
    readyRepository: { complete: async () => { completes++; return result() } },
  })
  assert.equal((await service.ready(capability)).outcome, 'NOT_STARTED')
  assert.equal(completes, 0)
})

test('repository exception is ambiguous and never retried', async () => {
  const value = fixture()
  const service = createGalleryAdminPreviewReadyService({
    publisher: value.publisher,
    readyRepository: { complete: async () => { throw new Error('D1') } },
  })
  assert.equal((await service.ready(value.capability)).outcome, 'D1_OUTCOME_UNKNOWN')
})

test('malformed repository result fails closed as DATA_INTEGRITY_FAILURE', async () => {
  const value = fixture({ outcome: 'READY_CONFIRMED', readyConfirmed: false, safeRetry: 'FORBIDDEN', cleanupAllowed: false })
  const pending = value.service.ready(value.capability)
  value.resolveComplete()
  assert.equal((await pending).outcome, 'DATA_INTEGRITY_FAILURE')
})

test('service exposes no caller identity, timestamp, SQL, retry, cleanup, or R2 authority', () => {
  const value = fixture()
  assert.deepEqual(Object.keys(value.service), ['ready'])
  assert.equal(value.service.ready.length, 1)
  for (const forbidden of ['retry', 'cleanup', 'delete', 'put', 'prepare', 'photoId', 'timestamp']) {
    assert.equal(forbidden in value.service, false)
  }
})
