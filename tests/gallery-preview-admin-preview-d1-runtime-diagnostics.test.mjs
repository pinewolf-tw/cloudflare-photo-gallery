import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createGalleryAdminPreviewD1RuntimeExceptionReporter,
  galleryAdminPreviewD1RuntimeExceptionCaptureEnabled,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewD1RuntimeDiagnostics.ts'

function environment(overrides = {}) {
  return {
    GALLERY_ENVIRONMENT: 'preview-test',
    GALLERY_DIAGNOSTICS_ENABLED: 'true',
    GALLERY_D1_RUNTIME_EXCEPTION_CAPTURE: 'initialize-run-v1',
    ...overrides,
  }
}

test('restricted D1 exception capture is disabled by default and requires all exact gates', () => {
  for (const candidate of [
    {},
    { GALLERY_ENVIRONMENT: 'preview-test', GALLERY_DIAGNOSTICS_ENABLED: 'true' },
    environment({ GALLERY_ENVIRONMENT: 'production' }),
    environment({ GALLERY_DIAGNOSTICS_ENABLED: 'false' }),
    environment({ GALLERY_D1_RUNTIME_EXCEPTION_CAPTURE: 'true' }),
    environment({ GALLERY_D1_RUNTIME_EXCEPTION_CAPTURE: 'initialize-run-v2' }),
  ]) {
    assert.equal(galleryAdminPreviewD1RuntimeExceptionCaptureEnabled(candidate), false)
    assert.equal(createGalleryAdminPreviewD1RuntimeExceptionReporter(candidate, () => {}), undefined)
  }
  assert.equal(galleryAdminPreviewD1RuntimeExceptionCaptureEnabled(environment()), true)
})

test('enabled reporter emits only fixed event plus bounded own message fields', () => {
  const records = []
  const reporter = createGalleryAdminPreviewD1RuntimeExceptionReporter(
    environment(),
    (record) => records.push(record),
  )
  const cause = new Error('restricted runtime detail')
  cause.cause = new Error('restricted nested detail')
  reporter(cause)
  assert.deepEqual(records, [{
    event: 'GALLERY_ADMIN_PREVIEW_D1_RUNTIME_EXCEPTION',
    message: 'restricted runtime detail',
    causeMessage: 'restricted nested detail',
  }])
  assert.deepEqual(Object.keys(records[0]), ['event', 'message', 'causeMessage'])
  assert.equal(Object.isFrozen(records[0]), true)
})

test('reporter never invokes accessors serializes Error objects or emits stack and arbitrary fields', () => {
  let accessed = 0
  const hostile = Object.defineProperties({}, {
    message: { enumerable: true, get() { accessed += 1; throw new Error('getter') } },
    cause: { enumerable: true, get() { accessed += 1; throw new Error('getter') } },
    stack: { enumerable: true, value: 'PRIVATE_STACK' },
    sql: { enumerable: true, value: 'PRIVATE_SQL' },
    bindings: { enumerable: true, value: ['PRIVATE_BINDING'] },
  })
  const records = []
  createGalleryAdminPreviewD1RuntimeExceptionReporter(environment(), (record) => records.push(record))(hostile)
  assert.equal(accessed, 0)
  assert.deepEqual(records, [{
    event: 'GALLERY_ADMIN_PREVIEW_D1_RUNTIME_EXCEPTION', message: null, causeMessage: null,
  }])
  const encoded = JSON.stringify(records)
  for (const forbidden of ['STACK', 'SQL', 'BINDING']) assert.equal(encoded.includes(forbidden), false)
})

test('message capture is bounded and writer failure cannot escape', () => {
  const records = []
  const reporter = createGalleryAdminPreviewD1RuntimeExceptionReporter(
    environment(),
    (record) => records.push(record),
  )
  reporter(new Error('x'.repeat(5000)))
  assert.equal(records[0].message.length, 4096)
  assert.doesNotThrow(() => createGalleryAdminPreviewD1RuntimeExceptionReporter(
    environment(),
    () => { throw new Error('tail unavailable') },
  )(new Error('private')))
})

test('hostile gate access fails closed without logging', () => {
  const env = environment()
  Object.defineProperty(env, 'GALLERY_D1_RUNTIME_EXCEPTION_CAPTURE', {
    enumerable: true, get() { throw new Error('hostile gate') },
  })
  assert.equal(galleryAdminPreviewD1RuntimeExceptionCaptureEnabled(env), false)
  assert.equal(createGalleryAdminPreviewD1RuntimeExceptionReporter(env, () => {}), undefined)
})
