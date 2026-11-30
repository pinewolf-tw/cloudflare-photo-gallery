import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  createGalleryAdminPreviewSealedPublisher,
  GalleryAdminPreviewSealedPublisherError,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewSealedPublisher.ts'

const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174003'
const ORIGINAL_KEY = `originals/submission_123e4567-e89b-42d3-a456-426614174002/${PHOTO_ID}/object_123e4567-e89b-42d3-a456-426614174004`
const DERIVATIVE_KEY = `admin-preview/${PHOTO_ID}/v2/${ATTEMPT_ID}/preview.webp`
const ORIGINAL_SHA = 'a'.repeat(64)
const THUMBNAIL = Uint8Array.from({ length: 257 }, (_, index) => index % 251)
const THUMBNAIL_SHA = sha256(THUMBNAIL)

test('conditional PUT plus exact GET issues a sealed publication capability with defensive reads', async () => {
  const fixture = createFixture()
  const publication = await fixture.publisher.publish(fixture.processorCapability)
  assert.equal(fixture.publisher.verify(publication), true)
  const first = fixture.publisher.read(publication)
  assert.equal(first.outcome, 'PUT_CONFIRMED')
  assert.equal(first.confirmationPath, 'PUT_RESPONSE_AND_EXACT_READBACK')
  assert.equal(first.exactObjectKey, DERIVATIVE_KEY)
  assert.equal(first.thumbnail.byteLength, THUMBNAIL.byteLength)
  assert.deepEqual(new Uint8Array(first.thumbnail.bytes), THUMBNAIL)
  new Uint8Array(first.thumbnail.bytes).fill(0)
  assert.deepEqual(new Uint8Array(fixture.publisher.read(publication).thumbnail.bytes), THUMBNAIL)
  assert.deepEqual(fixture.bucket.calls.put[0].options, {
    onlyIf: { etagDoesNotMatch: '*' },
    httpMetadata: { contentType: 'image/webp' },
  })
  assert.deepEqual(fixture.counts(), { put: 1, get: 1, delete: 0 })
})

test('conditional loser confirms an already stored exact publication without overwriting it', async () => {
  const fixture = createFixture({ putMode: 'null', existingBytes: THUMBNAIL })
  const publication = await fixture.publisher.publish(fixture.processorCapability)
  assert.equal(fixture.publisher.read(publication).confirmationPath, 'EXISTING_OBJECT_EXACT_READBACK')
  assert.deepEqual(fixture.counts(), { put: 1, get: 1, delete: 0 })
})

test('conditional loser with absent or mismatched object is rejected before write', async () => {
  for (const options of [
    { putMode: 'null' },
    { putMode: 'null', existingBytes: Uint8Array.of(1, 2, 3) },
  ]) {
    const fixture = createFixture(options)
    await rejectsOutcome(fixture.publisher.publish(fixture.processorCapability), 'PUT_REJECTED_BEFORE_WRITE')
    assert.deepEqual(fixture.counts(), { put: 1, get: 1, delete: 0 })
  }
})

test('throw before write and negative read remain ambiguous without retry or cleanup', async () => {
  const fixture = createFixture({ putMode: 'throw-before' })
  await rejectsOutcome(fixture.publisher.publish(fixture.processorCapability), 'PUT_OUTCOME_UNKNOWN')
  assert.deepEqual(fixture.counts(), { put: 1, get: 1, delete: 0 })
})

test('commit then throw is confirmed only through exact read-back', async () => {
  const fixture = createFixture({ putMode: 'commit-then-throw' })
  const publication = await fixture.publisher.publish(fixture.processorCapability)
  assert.equal(fixture.publisher.read(publication).confirmationPath, 'AMBIGUOUS_PUT_EXACT_READBACK')
  assert.deepEqual(fixture.counts(), { put: 1, get: 1, delete: 0 })
})

test('commit then throw with unavailable GET remains unknown and never deletes', async () => {
  const fixture = createFixture({ putMode: 'commit-then-throw', getMode: 'throw' })
  await rejectsOutcome(fixture.publisher.publish(fixture.processorCapability), 'PUT_OUTCOME_UNKNOWN')
  assert.deepEqual(fixture.counts(), { put: 1, get: 1, delete: 0 })
})

test('successful PUT still fails closed when exact GET mismatches or is unavailable', async () => {
  for (const options of [{ getMode: 'mismatch' }, { getMode: 'throw' }]) {
    const fixture = createFixture(options)
    await rejectsOutcome(fixture.publisher.publish(fixture.processorCapability), 'PUT_OUTCOME_UNKNOWN')
    assert.deepEqual(fixture.counts(), { put: 1, get: 1, delete: 0 })
  }
})

test('wrong read-back key rejects success, conditional loser, and ambiguous PUT without another write', async () => {
  for (const [options, outcome] of [
    [{ getMode: 'wrong-key' }, 'PUT_OUTCOME_UNKNOWN'],
    [{ putMode: 'null', existingBytes: THUMBNAIL, getMode: 'wrong-key' }, 'PUT_REJECTED_BEFORE_WRITE'],
    [{ putMode: 'commit-then-throw', getMode: 'wrong-key' }, 'PUT_OUTCOME_UNKNOWN'],
  ]) {
    const fixture = createFixture(options)
    await rejectsOutcome(fixture.publisher.publish(fixture.processorCapability), outcome)
    assert.deepEqual(fixture.bucket.calls.get, [DERIVATIVE_KEY])
    assert.deepEqual(fixture.counts(), { put: 1, get: 1, delete: 0 })
  }
})

test('missing read-back key fails closed without issuing a publication capability', async () => {
  const fixture = createFixture({ getMode: 'missing-key' })
  await rejectsOutcome(fixture.publisher.publish(fixture.processorCapability), 'PUT_OUTCOME_UNKNOWN')
  assert.deepEqual(fixture.counts(), { put: 1, get: 1, delete: 0 })
})

test('hostile read-back key accessor is never invoked and fails closed', async () => {
  let getterCalls = 0
  const fixture = createFixture({ getMode: 'accessor-key', onKeyGetter: () => { getterCalls++; throw new Error('secret') } })
  await rejectsOutcome(fixture.publisher.publish(fixture.processorCapability), 'PUT_OUTCOME_UNKNOWN')
  assert.equal(getterCalls, 0)
  assert.deepEqual(fixture.counts(), { put: 1, get: 1, delete: 0 })
})

test('malformed PUT result cannot authorize publication', async () => {
  const fixture = createFixture({ putMode: 'malformed', getMode: 'negative' })
  await rejectsOutcome(fixture.publisher.publish(fixture.processorCapability), 'PUT_OUTCOME_UNKNOWN')
  assert.deepEqual(fixture.counts(), { put: 1, get: 1, delete: 0 })
})

test('forged, copied, serialized, proxied, and cross-processor capabilities never dispatch', async () => {
  const fixture = createFixture()
  const other = createFixture()
  const values = [
    {},
    { ...fixture.processorCapability },
    JSON.parse(JSON.stringify(fixture.processorCapability)),
    new Proxy(fixture.processorCapability, {}),
    other.processorCapability,
  ]
  for (const value of values) await rejectsOutcome(fixture.publisher.publish(value), 'NOT_STARTED')
  assert.deepEqual(fixture.counts(), { put: 0, get: 0, delete: 0 })
})

test('invalid key, original namespace, and thumbnail SHA fail before PUT', async () => {
  for (const recordOverrides of [
    { exactObjectKey: `${DERIVATIVE_KEY}-wrong` },
    { exactObjectKey: ORIGINAL_KEY, originalObjectKey: ORIGINAL_KEY },
    { thumbnailSha256: 'f'.repeat(64) },
  ]) {
    const fixture = createFixture({ recordOverrides, alignSession: true })
    await rejectsOutcome(fixture.publisher.publish(fixture.processorCapability), 'NOT_STARTED')
    assert.deepEqual(fixture.counts(), { put: 0, get: 0, delete: 0 })
  }
})

test('thumbnail bytes are snapshotted before asynchronous hashing and PUT', async () => {
  const fixture = createFixture()
  const publicationPromise = fixture.publisher.publish(fixture.processorCapability)
  new Uint8Array(fixture.record.thumbnail.bytes).fill(0)
  fixture.record.thumbnail.width = 1
  fixture.record.exactObjectKey = 'attacker/key'
  const publication = await publicationPromise
  assert.deepEqual(new Uint8Array(fixture.publisher.read(publication).thumbnail.bytes), THUMBNAIL)
  assert.deepEqual(new Uint8Array(fixture.bucket.calls.put[0].bytes), THUMBNAIL)
})

test('concurrent and repeated publication memoize one dispatch and one verified capability', async () => {
  const fixture = createFixture({ putWait: true })
  const first = fixture.publisher.publish(fixture.processorCapability)
  const second = fixture.publisher.publish(fixture.processorCapability)
  await fixture.bucket.putStarted
  assert.equal(fixture.bucket.calls.put.length, 1)
  fixture.bucket.releasePut()
  const [firstCapability, secondCapability] = await Promise.all([first, second])
  assert.equal(firstCapability, secondCapability)
  assert.equal(await fixture.publisher.publish(fixture.processorCapability), firstCapability)
  assert.deepEqual(fixture.counts(), { put: 1, get: 1, delete: 0 })
})

test('ambiguous failures are memoized and never trigger a second PUT', async () => {
  const fixture = createFixture({ putMode: 'throw-before' })
  await rejectsOutcome(fixture.publisher.publish(fixture.processorCapability), 'PUT_OUTCOME_UNKNOWN')
  await rejectsOutcome(fixture.publisher.publish(fixture.processorCapability), 'PUT_OUTCOME_UNKNOWN')
  assert.deepEqual(fixture.counts(), { put: 1, get: 1, delete: 0 })
})

test('publication capabilities are instance-scoped and structural forgeries fail', async () => {
  const first = createFixture()
  const second = createFixture()
  const capability = await first.publisher.publish(first.processorCapability)
  for (const value of [
    { kind: capability.kind },
    { ...capability },
    JSON.parse(JSON.stringify(capability)),
    structuredClone(capability),
    new Proxy(capability, {}),
    Object.create(capability),
  ]) {
    assert.equal(first.publisher.verify(value), false)
    assert.throws(() => first.publisher.read(value), TypeError)
  }
  assert.equal(second.publisher.verify(capability), false)
  assert.throws(() => second.publisher.read(capability), TypeError)
})

test('publish accepts no caller key, bytes, bucket, retry, delete, READY, or cleanup authority', async () => {
  const fixture = createFixture()
  const hostileBucket = createBucket()
  const publication = await fixture.publisher.publish(
    fixture.processorCapability,
    { exactObjectKey: 'attacker/key', bytes: Uint8Array.of(9).buffer, previewBucket: hostileBucket },
  )
  const serialized = JSON.stringify(fixture.publisher.read(publication)).toLowerCase()
  assert.equal(hostileBucket.calls.put.length, 0)
  for (const forbidden of ['retry', 'cleanup', 'delete', 'ready', 'watermarkdomain', 'watermarktext']) {
    assert.equal(serialized.includes(forbidden), false)
  }
  assert.deepEqual(fixture.counts(), { put: 1, get: 1, delete: 0 })
})

function createFixture(options = {}) {
  const processor = createProcessor()
  const thumbnailBytes = options.thumbnailBytes ?? THUMBNAIL.slice()
  const record = sealedRecord({ thumbnailBytes, ...(options.recordOverrides ?? {}) }, options.alignSession)
  const processorCapability = processor.issue(record)
  const bucket = createBucket(options)
  const publisher = createGalleryAdminPreviewSealedPublisher({ processor, previewBucket: bucket })
  return {
    processor,
    processorCapability,
    record,
    bucket,
    publisher,
    counts: () => ({ put: bucket.calls.put.length, get: bucket.calls.get.length, delete: bucket.calls.delete.length }),
  }
}

function createProcessor() {
  const records = new WeakMap()
  return Object.freeze({
    issue(record) {
      const capability = Object.freeze({ kind: 'SEALED_ADMIN_PREVIEW_PROCESSING_CAPABILITY' })
      records.set(capability, record)
      return capability
    },
    verify(value) { return typeof value === 'object' && value !== null && records.has(value) },
    read(value) {
      const record = records.get(value)
      if (!record) throw new TypeError('untrusted')
      return record
    },
  })
}

function createBucket(options = {}) {
  const calls = { put: [], get: [], delete: [] }
  const objects = new Map()
  if (options.existingBytes) store(DERIVATIVE_KEY, options.existingBytes)
  let releasePut
  let putStartedResolve
  const putStarted = new Promise((resolve) => { putStartedResolve = resolve })
  const putGate = options.putWait ? new Promise((resolve) => { releasePut = resolve }) : null

  function store(key, bytes) {
    objects.set(key, { bytes: copyBuffer(bytes), contentType: 'image/webp' })
  }

  return {
    calls,
    putStarted,
    releasePut: () => releasePut?.(),
    async put(key, bytes, putOptions) {
      calls.put.push({ key, bytes: bytes.slice(0), options: structuredClone(putOptions) })
      putStartedResolve()
      if (putGate) await putGate
      if (options.putMode === 'throw-before') throw new Error(`secret ${key}`)
      if (options.putMode === 'null') return null
      store(key, new Uint8Array(bytes))
      if (options.putMode === 'commit-then-throw') throw new Error(`secret ${key}`)
      if (options.putMode === 'malformed') return {}
      return { key, size: bytes.byteLength, etag: 'etag', version: 'version' }
    },
    async get(key) {
      calls.get.push(key)
      if (options.getMode === 'throw') throw new Error(`secret ${key}`)
      if (options.getMode === 'negative') return null
      const stored = objects.get(key)
      if (!stored) return null
      const bytes = options.getMode === 'mismatch' ? Uint8Array.of(1, 2, 3) : stored.bytes
      const result = {
        key,
        size: bytes.byteLength,
        httpMetadata: { contentType: stored.contentType },
        async arrayBuffer() { return bytes.slice(0) },
      }
      if (options.getMode === 'wrong-key') result.key = `${key}-wrong`
      if (options.getMode === 'missing-key') delete result.key
      if (options.getMode === 'accessor-key') {
        delete result.key
        Object.defineProperty(result, 'key', { enumerable: true, get: options.onKeyGetter })
      }
      return result
    },
    async delete(key) {
      calls.delete.push(key)
      objects.delete(key)
    },
  }
}

function sealedRecord(overrides = {}, alignSession = false) {
  const exactObjectKey = overrides.exactObjectKey ?? DERIVATIVE_KEY
  const thumbnailBytes = overrides.thumbnailBytes ?? THUMBNAIL
  const thumbnailSha256 = overrides.thumbnailSha256 ?? THUMBNAIL_SHA
  const sessionKey = alignSession ? exactObjectKey : DERIVATIVE_KEY
  return {
    photoId: PHOTO_ID,
    version: 2,
    revision: 1,
    attemptId: ATTEMPT_ID,
    exactObjectKey,
    originalObjectKey: overrides.originalObjectKey ?? ORIGINAL_KEY,
    originalSha256: ORIGINAL_SHA,
    photographerName: '攝影者 📷',
    thumbnailSha256,
    thumbnail: { bytes: copyBuffer(thumbnailBytes), mimeType: 'image/webp', width: 360, height: 480 },
    decoded: { decoder: 'cloudflare-images', probeFormat: 'image/webp', sha256: thumbnailSha256 },
    evidence: {},
    finalSession: {
      kind: 'PROCESSING_SESSION_SNAPSHOT',
      source: {
        photoId: PHOTO_ID,
        photoStatus: 'pending',
        originalObjectKey: ORIGINAL_KEY,
        originalSha256: ORIGINAL_SHA,
        originalMimeType: 'image/webp',
      },
      revision: 1,
      claim: {
        photoId: PHOTO_ID,
        expectedCreatedAt: '2026-10-25T01:00:00.000Z',
        attemptId: ATTEMPT_ID,
        exactObjectKey: sessionKey,
        claimedSourceSha256: ORIGINAL_SHA,
        updatedAt: '2026-10-25T01:01:00.000Z',
      },
    },
  }
}

async function rejectsOutcome(promise, outcome) {
  await assert.rejects(promise, (error) => error instanceof GalleryAdminPreviewSealedPublisherError
    && error.outcome === outcome && !error.message.includes(DERIVATIVE_KEY) && !error.message.includes('secret'))
}

function copyBuffer(value) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value)
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}
