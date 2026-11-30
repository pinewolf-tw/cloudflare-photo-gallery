import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  GalleryAdminPreviewRepositoryError,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewRepository.ts'
import {
  GALLERY_ADMIN_PREVIEW_PROCESSOR_FAILURE_EVIDENCE_STATUS,
  createGalleryAdminPreviewSealedProcessor,
  GalleryAdminPreviewSealedProcessorError,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewSealedProcessor.ts'

const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174003'
const ORIGINAL_KEY = `originals/submission_123e4567-e89b-42d3-a456-426614174002/${PHOTO_ID}/object_123e4567-e89b-42d3-a456-426614174004`
const DERIVATIVE_KEY = `admin-preview/${PHOTO_ID}/v2/${ATTEMPT_ID}/preview.webp`
const CREATED = '2026-10-25T01:00:00.000Z'
const CLAIMED = '2026-10-25T01:01:00.000Z'
const PHOTOGRAPHER = '攝影者 📷'
const ORIGINAL = webpLossless(600, 800)
const THUMBNAIL = webpLossless(360, 480)
const DISPLAY = webpLossless(600, 800)
const ORIGINAL_SHA = sha256(ORIGINAL)
const THUMBNAIL_SHA = sha256(THUMBNAIL)

test('sealed processor performs process, exact decode validation, final reread, and defensive capability reads', async () => {
  const fixture = createFixture()
  const processor = createGalleryAdminPreviewSealedProcessor(fixture.dependencies)
  const capability = await processor.process(PHOTO_ID)
  assert.equal(processor.verify(capability), true)
  const first = processor.read(capability)
  assert.deepEqual(new Uint8Array(first.thumbnail.bytes), THUMBNAIL)
  new Uint8Array(first.thumbnail.bytes).fill(0)
  assert.deepEqual(new Uint8Array(processor.read(capability).thumbnail.bytes), THUMBNAIL)
  assert.equal(first.thumbnailSha256, THUMBNAIL_SHA)
  assert.equal(first.decoded.sha256, THUMBNAIL_SHA)
  assert.equal(first.photographerName, PHOTOGRAPHER)
  assert.equal(first.finalSession.claim.attemptId, ATTEMPT_ID)
  assert.deepEqual(fixture.calls, { context: 2, original: 1, process: 1, validate: 1, requestId: 2 })
})

test('initial absence, read unavailability, and malformed context fail closed before side effects', async () => {
  for (const [options, code] of [
    [{ initial: { kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' } }, 'NOT_ELIGIBLE'],
    [{ contextError: new GalleryAdminPreviewRepositoryError('READ_UNAVAILABLE') }, 'READ_UNAVAILABLE'],
    [{ initial: { kind: 'FOUND', photographerName: PHOTOGRAPHER, preview: {} } }, 'DATA_INTEGRITY_FAILURE'],
  ]) {
    const fixture = createFixture(options)
    await rejectsCode(fixture.processor.process(PHOTO_ID), code)
    assert.equal(fixture.calls.original, 0)
  }
})

test('hostile context accessors and throwing reflection proxies fail closed before side effects', async () => {
  const accessor = context()
  Object.defineProperty(accessor, 'kind', { enumerable: true, get: () => 'FOUND' })
  for (const initial of [accessor, new Proxy(context(), { ownKeys() { throw new Error('secret') } })]) {
    const fixture = createFixture({ initial })
    await rejectsCode(fixture.processor.process(PHOTO_ID), 'DATA_INTEGRITY_FAILURE')
    assert.equal(fixture.calls.original, 0)
  }
})

test('invalid photo ID and request ID generator failures fail closed', async () => {
  await rejectsCode(createFixture().processor.process('photo_invalid'), 'DATA_INTEGRITY_FAILURE')
  for (const nextRequestId of [() => 'short', () => { throw new Error('secret') }]) {
    const fixture = createFixture({ nextRequestId })
    await rejectsCode(fixture.processor.process(PHOTO_ID), 'DATA_INTEGRITY_FAILURE')
    assert.equal(fixture.calls.process, 0)
  }
})

test('original failure, identity mismatch, and SHA mismatch become SOURCE_UNAVAILABLE without retry', async () => {
  for (const options of [
    { originalError: true },
    { originalSource: { originalObjectKey: `${ORIGINAL_KEY}-wrong` } },
    { originalBytes: webpLossless(320, 240) },
  ]) {
    const fixture = createFixture(options)
    await rejectsCode(fixture.processor.process(PHOTO_ID), 'SOURCE_UNAVAILABLE')
    assert.equal(fixture.calls.original, 1)
    assert.equal(fixture.calls.process, 0)
  }
})

test('same-reader missing and unavailable failures create immutable authoritative processor evidence', async () => {
  assert.equal(GALLERY_ADMIN_PREVIEW_PROCESSOR_FAILURE_EVIDENCE_STATUS, 'LOCAL_ONLY_NOT_AUTHORITY_CAPABILITY')
  for (const readerFailureKind of ['SOURCE_MISSING', 'SOURCE_READ_UNAVAILABLE']) {
    const fixture = createFixture({ readerFailureKind })
    const error = await captureError(fixture.processor.process(PHOTO_ID))
    assert.equal(error instanceof GalleryAdminPreviewSealedProcessorError, true)
    assert.equal(error.code, 'SOURCE_UNAVAILABLE')
    assert.equal(fixture.processor.verifyFailureEvidence(error), true)
    const record = fixture.processor.readFailureEvidence(error)
    assert.deepEqual(record, {
      photoId: PHOTO_ID, version: 2, revision: 1, attemptId: ATTEMPT_ID,
      exactObjectKey: DERIVATIVE_KEY, claimedSourceSha256: ORIGINAL_SHA,
      expectedCreatedAt: CREATED, attemptCreatedAt: CLAIMED, readerFailureKind,
      failureStage: 'ORIGINAL_READ', classification: 'SOURCE_UNAVAILABLE',
      r2PreviewEffect: 'NONE_CONFIRMED',
    })
    assert.equal(Object.isFrozen(error), true)
    assert.equal(Object.isFrozen(record), true)
    assert.throws(() => { record.photoId = 'forged' }, TypeError)
    assert.equal(fixture.processor.readFailureEvidence(error).photoId, PHOTO_ID)
    assert.deepEqual(fixture.calls, { context: 2, original: 1, process: 0, validate: 0, requestId: 0 })
  }
})

test('ordinary, forged, cross-reader, proxy, and invalid-context failures never create processor evidence', async () => {
  const foreign = createFixture()
  const foreignFailure = foreign.readerFailure('SOURCE_MISSING')
  for (const originalThrown of [
    new TypeError('ordinary'),
    Object.freeze({ kind: 'SEALED_ADMIN_PREVIEW_ORIGINAL_FAILURE' }),
    foreignFailure,
    new Proxy(foreignFailure, {}),
  ]) {
    const fixture = createFixture({ originalThrown })
    const error = await captureError(fixture.processor.process(PHOTO_ID))
    assert.equal(error.code, 'SOURCE_UNAVAILABLE')
    assert.equal(fixture.processor.verifyFailureEvidence(error), false)
    assert.throws(() => fixture.processor.readFailureEvidence(error), TypeError)
    assert.equal(fixture.calls.context, 1)
  }
})

test('ineligible or mismatched sealed reader records never become source-unavailable evidence', async () => {
  const cases = [
    { readerFailureKind: 'SOURCE_INTEGRITY_MISMATCH' },
    { readerFailureKind: 'SOURCE_IDENTITY_MISMATCH' },
    { readerFailureKind: 'INVALID_READER_CONTEXT', sourceIdentityTrusted: false },
    { readerFailureKind: 'UNKNOWN_FAILURE' },
    { readerFailureKind: 'SOURCE_MISSING', failureRecord: { photoId: 'photo_123e4567-e89b-42d3-a456-426614174099' } },
    { readerFailureKind: 'SOURCE_MISSING', failureRecord: { originalObjectKey: `${ORIGINAL_KEY}-wrong` } },
    { readerFailureKind: 'SOURCE_MISSING', failureRecord: { originalSha256: 'f'.repeat(64) } },
    { readerFailureKind: 'SOURCE_MISSING', failureRecord: { originalMimeType: 'image/png' } },
    { readerFailureKind: 'SOURCE_MISSING', failureRecord: { extra: true } },
  ]
  for (const options of cases) {
    const fixture = createFixture(options)
    const error = await captureError(fixture.processor.process(PHOTO_ID))
    assert.equal(error.code, 'SOURCE_UNAVAILABLE')
    assert.equal(fixture.processor.verifyFailureEvidence(error), false)
    assert.equal(fixture.calls.context, 1)
  }
})

test('authoritative reread failures and stale processing identity prevent evidence issuance', async () => {
  const historyMismatch = context()
  historyMismatch.preview.current.history.putOutcome = 'SUCCEEDED'
  const cases = [
    { readerFailureKind: 'SOURCE_MISSING', finalError: new GalleryAdminPreviewRepositoryError('READ_UNAVAILABLE') },
    { readerFailureKind: 'SOURCE_MISSING', final: { kind: 'FOUND', photographerName: PHOTOGRAPHER, preview: {} } },
    { readerFailureKind: 'SOURCE_MISSING', final: context({ preview: { attemptId: 'attempt_123e4567-e89b-42d3-a456-426614174099' } }) },
    { readerFailureKind: 'SOURCE_MISSING', final: context({ preview: { revision: 2 } }) },
    { readerFailureKind: 'SOURCE_MISSING', final: context({ source: { originalSha256: 'f'.repeat(64) } }) },
    { readerFailureKind: 'SOURCE_MISSING', final: context({ preview: { objectKey: `${DERIVATIVE_KEY}-wrong` } }) },
    { readerFailureKind: 'SOURCE_MISSING', final: historyMismatch },
  ]
  for (const options of cases) {
    const fixture = createFixture(options)
    const error = await captureError(fixture.processor.process(PHOTO_ID))
    assert.equal(fixture.processor.verifyFailureEvidence(error), false)
    assert.equal(fixture.calls.process, 0)
  }
})

test('processor failure evidence is instance-scoped and rejects copies and proxy wrappers', async () => {
  const first = createFixture({ readerFailureKind: 'SOURCE_MISSING' }).processor
  const second = createFixture().processor
  const evidence = await captureError(first.process(PHOTO_ID))
  for (const value of [{ ...evidence }, structuredClone({ kind: evidence.kind }), new Proxy(evidence, {})]) {
    assert.equal(first.verifyFailureEvidence(value), false)
    assert.throws(() => first.readFailureEvidence(value), TypeError)
  }
  assert.equal(second.verifyFailureEvidence(evidence), false)
  assert.throws(() => second.readFailureEvidence(evidence), TypeError)
})

test('constructor requires and safely binds all reader methods without using hostile method bind properties', async () => {
  const baseline = createFixture().dependencies
  for (const missing of ['read', 'verifyFailure', 'readFailure']) {
    const originalReader = { ...baseline.originalReader }
    delete originalReader[missing]
    assert.throws(() => createGalleryAdminPreviewSealedProcessor({ ...baseline, originalReader }), TypeError)
  }

  const readerFailures = new WeakMap()
  const originalReader = {
    expectedThis: null,
    async read() {
      assert.equal(this, originalReader)
      return { kind: 'VALIDATED_PRIVATE_ORIGINAL', source: { ...context().preview.source }, bytes: buffer(ORIGINAL) }
    },
    verifyFailure(value) { assert.equal(this, originalReader); return readerFailures.has(value) },
    readFailure(value) { assert.equal(this, originalReader); return readerFailures.get(value) },
  }
  for (const methodName of ['read', 'verifyFailure', 'readFailure']) {
    Object.defineProperty(originalReader[methodName], 'bind', {
      get() { throw new Error('hostile bind must not run') },
    })
  }
  const processor = createGalleryAdminPreviewSealedProcessor({ ...baseline, originalReader })
  assert.equal(processor.verify(await processor.process(PHOTO_ID)), true)
})

test('failure evidence exposes no authority, retry, cleanup, R2 mutation, or original error', async () => {
  const fixture = createFixture({ readerFailureKind: 'SOURCE_MISSING' })
  const evidence = await captureError(fixture.processor.process(PHOTO_ID))
  const serialized = JSON.stringify(fixture.processor.readFailureEvidence(evidence)).toLowerCase()
  for (const forbidden of ['retry', 'cleanup', 'delete', 'put', 'authority', 'issuer', 'error', 'r2object']) {
    assert.equal(serialized.includes(forbidden), false)
  }
  assert.deepEqual(fixture.calls, { context: 2, original: 1, process: 0, validate: 0, requestId: 0 })
})

test('process failure and hostile process results become PROCESSING_UNAVAILABLE', async () => {
  for (const options of [
    { processError: true },
    { processResult: { decoded: true } },
    { processOverrides: { watermarkText: 'forged' } },
    { processSource: { sha256: 'f'.repeat(64) } },
  ]) {
    const fixture = createFixture(options)
    await rejectsCode(fixture.processor.process(PHOTO_ID), 'PROCESSING_UNAVAILABLE')
    assert.equal(fixture.calls.process, 1)
    assert.equal(fixture.calls.validate, 0)
  }
})

test('process result is snapshotted before validate await and caller mutation cannot change evidence', async () => {
  let release
  const fixture = createFixture({ validateWait: new Promise((resolve) => { release = resolve }) })
  const promise = fixture.processor.process(PHOTO_ID)
  await fixture.validateStarted
  fixture.processResult.source.sha256 = 'f'.repeat(64)
  new Uint8Array(fixture.processResult.thumbnail.bytes).fill(0)
  release()
  const record = fixture.processor.read(await promise)
  assert.equal(record.originalSha256, ORIGINAL_SHA)
  assert.deepEqual(new Uint8Array(record.thumbnail.bytes), THUMBNAIL)
})

test('decode validation requires a distinct trusted request ID and exact thumbnail identity', async () => {
  for (const options of [
    { requestIds: ['trusted_request_0001', 'trusted_request_0001'] },
    { validateError: true },
    { validation: { sha256: 'f'.repeat(64) } },
    { validation: { detectedMimeType: 'image/png' } },
    { validation: { width: 359 } },
    { validation: { height: 479 } },
    { validation: { isAnimated: true } },
    { validation: { orientation: 2 } },
    { validation: { decoded: true } },
  ]) await rejectsCode(createFixture(options).processor.process(PHOTO_ID), 'DECODE_VALIDATION_FAILED')
})

test('final photographer, source, claim, FAILED, RETIRED, and absence races reject issuance', async () => {
  const finalValues = [
    [context({ photographerName: '另一位攝影者' }), 'STATE_CHANGED'],
    [context({ source: { originalSha256: 'f'.repeat(64) } }), 'DATA_INTEGRITY_FAILURE'],
    [context({ preview: { attemptId: 'attempt_123e4567-e89b-42d3-a456-426614174099' } }), 'DATA_INTEGRITY_FAILURE'],
    [context({ preview: { status: 'FAILED', errorCode: 'PROCESSING_FAILED', revision: 2 } }), 'DATA_INTEGRITY_FAILURE'],
    [context({ preview: { status: 'RETIRED', revision: 2 } }), 'DATA_INTEGRITY_FAILURE'],
    [{ kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' }, 'STATE_CHANGED'],
  ]
  for (const [final, code] of finalValues) {
    await rejectsCode(createFixture({ final }).processor.process(PHOTO_ID), code)
  }
})

test('final read unavailability and malformed final context fail closed', async () => {
  await rejectsCode(createFixture({ finalError: new GalleryAdminPreviewRepositoryError('READ_UNAVAILABLE') })
    .processor.process(PHOTO_ID), 'READ_UNAVAILABLE')
  await rejectsCode(createFixture({ final: { kind: 'FOUND', photographerName: PHOTOGRAPHER, preview: {} } })
    .processor.process(PHOTO_ID), 'DATA_INTEGRITY_FAILURE')
})

test('plain, spread, JSON, structuredClone, Proxy, and prototype forgeries are rejected', async () => {
  const first = createFixture().processor
  const capability = await first.process(PHOTO_ID)
  const values = [
    { kind: capability.kind },
    { ...capability },
    JSON.parse(JSON.stringify(capability)),
    structuredClone(capability),
    new Proxy(capability, {}),
    Object.create(capability),
  ]
  for (const value of values) {
    assert.equal(first.verify(value), false)
    assert.throws(() => first.read(value), TypeError)
  }
})

test('capabilities are factory-instance scoped and external mutation cannot alter identity', async () => {
  const first = createFixture().processor
  const second = createFixture().processor
  const capability = await first.process(PHOTO_ID)
  assert.equal(second.verify(capability), false)
  assert.throws(() => second.read(capability), TypeError)
  assert.equal(Object.isFrozen(capability), true)
  assert.throws(() => { capability.kind = 'forged' }, TypeError)
  assert.equal(first.read(capability).attemptId, ATTEMPT_ID)
})

test('the core exposes no retry, cleanup, R2 mutation, READY mutation, or fallback authority', async () => {
  const fixture = createFixture()
  const record = fixture.processor.read(await fixture.processor.process(PHOTO_ID))
  const serialized = JSON.stringify(record).toLowerCase()
  for (const forbidden of ['retry', 'cleanup', 'putsuccess', 'readyauthorization', 'publicurl', 'fallback']) {
    assert.equal(serialized.includes(forbidden), false)
  }
  assert.deepEqual(fixture.calls, { context: 2, original: 1, process: 1, validate: 1, requestId: 2 })
})

function createFixture(options = {}) {
  const calls = { context: 0, original: 0, process: 0, validate: 0, requestId: 0 }
  const initial = options.initial ?? context()
  const final = options.final ?? context()
  const requestIds = options.requestIds ?? ['trusted_request_0001', 'trusted_request_0002']
  let validateStartedResolve
  const validateStarted = new Promise((resolve) => { validateStartedResolve = resolve })
  const processResult = options.processResult ?? processingResult(options)
  const readerFailures = new WeakMap()
  function readerFailure(failureKind, overrides = options.failureRecord ?? {}) {
    const failure = Object.freeze(Object.assign(new TypeError('sealed reader failure'), {
      kind: 'SEALED_ADMIN_PREVIEW_ORIGINAL_FAILURE',
    }))
    readerFailures.set(failure, Object.freeze({
      failureKind,
      sourceIdentityTrusted: options.sourceIdentityTrusted ?? failureKind !== 'INVALID_READER_CONTEXT',
      photoId: PHOTO_ID,
      originalObjectKey: ORIGINAL_KEY,
      originalSha256: ORIGINAL_SHA,
      originalMimeType: 'image/webp',
      ...overrides,
    }))
    return failure
  }
  const dependencies = {
    contextReader: {
      async getPendingPhotoProcessingContext() {
        calls.context++
        if (calls.context === 1 && options.contextError) throw options.contextError
        if (calls.context === 2 && options.finalError) throw options.finalError
        return calls.context === 1 ? initial : final
      },
    },
    originalReader: {
      async read() {
        calls.original++
        if (options.originalThrown) throw options.originalThrown
        if (options.readerFailureKind) throw readerFailure(options.readerFailureKind)
        if (options.originalError) throw new Error('secret')
        return {
          kind: 'VALIDATED_PRIVATE_ORIGINAL',
          source: { ...context().preview.source, ...(options.originalSource ?? {}) },
          bytes: buffer(options.originalBytes ?? ORIGINAL),
        }
      },
      verifyFailure(value) { return typeof value === 'object' && value !== null && readerFailures.has(value) },
      readFailure(value) {
        const record = readerFailures.get(value)
        if (!record) throw new TypeError('Untrusted failure.')
        return Object.freeze({ ...record })
      },
    },
    imageWorker: {
      async process(request) {
        calls.process++
        if (options.processError) throw new Error('secret')
        assert.equal(request.photographerName, PHOTOGRAPHER)
        assert.deepEqual(new Uint8Array(request.input.bytes), ORIGINAL)
        return processResult
      },
      async validate(request) {
        calls.validate++
        validateStartedResolve()
        if (options.validateWait) await options.validateWait
        if (options.validateError) throw new Error('secret')
        assert.deepEqual(new Uint8Array(request.input.bytes), THUMBNAIL)
        return {
          detectedMimeType: 'image/webp', width: 360, height: 480, orientation: 1,
          isAnimated: false, sha256: THUMBNAIL_SHA, ...(options.validation ?? {}),
        }
      },
    },
    nextRequestId: options.nextRequestId ?? (() => {
      const value = requestIds[calls.requestId]
      calls.requestId++
      return value
    }),
  }
  const processor = createGalleryAdminPreviewSealedProcessor(dependencies)
  return { calls, dependencies, processor, processResult, validateStarted, readerFailure }
}

function context(overrides = {}) {
  const source = {
    photoId: PHOTO_ID, photoStatus: 'pending', originalObjectKey: ORIGINAL_KEY,
    originalSha256: ORIGINAL_SHA, originalMimeType: 'image/webp', ...(overrides.source ?? {}),
  }
  const previewOverrides = overrides.preview ?? {}
  const preview = {
    photoId: PHOTO_ID, photoStatus: 'pending', status: 'PROCESSING', version: 2,
    attemptId: ATTEMPT_ID, objectKey: DERIVATIVE_KEY, mimeType: null, byteLength: null,
    width: null, height: null, sourceSha256: null, claimedSourceSha256: ORIGINAL_SHA,
    errorCode: null, createdAt: CREATED, updatedAt: CLAIMED, completedAt: null,
    ...previewOverrides,
  }
  const current = {
    revision: previewOverrides.revision ?? 1,
    preview,
    history: {
      photoId: PHOTO_ID, version: 2, attemptId: ATTEMPT_ID, exactObjectKey: DERIVATIVE_KEY,
      attemptStatus: 'PROCESSING', sourceSha256: null, claimedSourceSha256: ORIGINAL_SHA,
      putOutcome: 'UNKNOWN', createdAt: CLAIMED, updatedAt: CLAIMED, completedAt: null,
    },
  }
  delete preview.revision
  return {
    kind: 'FOUND', photographerName: overrides.photographerName ?? PHOTOGRAPHER,
    preview: { kind: 'FOUND', source, current },
  }
}

function processingResult(options = {}) {
  return {
    source: {
      detectedMimeType: 'image/webp', width: 600, height: 800, orientation: 1,
      isAnimated: false, sha256: ORIGINAL_SHA, ...(options.processSource ?? {}),
    },
    metadataStripped: true,
    watermarkText: `© ${PHOTOGRAPHER} | Photo Gallery`,
    display: { bytes: buffer(DISPLAY), mimeType: 'image/webp', width: 600, height: 800 },
    thumbnail: { bytes: buffer(THUMBNAIL), mimeType: 'image/webp', width: 360, height: 480 },
    ...(options.processOverrides ?? {}),
  }
}

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (error) => error instanceof GalleryAdminPreviewSealedProcessorError
    && error.code === code && !error.message.toLowerCase().includes('secret'))
}

async function captureError(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  assert.fail('Expected promise to reject.')
}

function buffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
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
