import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { GalleryAdminPreviewOriginalReader } from '../gallery-preview/functions/_lib/galleryAdminPreviewOriginalReader.ts'

const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const KEY = `originals/submission_123e4567-e89b-42d3-a456-426614174002/${PHOTO_ID}/object_123e4567-e89b-42d3-a456-426614174003`
const BYTES = webpLossless(320, 240)

function source(overrides = {}) {
  return {
    photoId: PHOTO_ID, photoStatus: 'pending', originalObjectKey: KEY,
    originalSha256: sha256(BYTES), originalMimeType: 'image/webp', ...overrides,
  }
}

function bucket(options = {}) {
  const calls = { get: 0, arrayBuffer: 0, head: 0, put: 0, delete: 0 }
  const api = {
    calls,
    async get() {
      calls.get++
      if (options.getError) throw new Error('private')
      if (options.missing) return null
      if (options.object) return options.object
      const bytes = options.bytes ?? BYTES
      return {
        size: options.size ?? bytes.byteLength,
        customMetadata: { sha256: options.metadataSha ?? '0'.repeat(64), publicUrl: 'forged' },
        async arrayBuffer() {
          calls.arrayBuffer++
          if (options.bodyError) throw new Error('private')
          if ('bodyResult' in options) return options.bodyResult
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
        },
      }
    },
    async head() { calls.head++; return null },
    async put() { calls.put++ },
    async delete() { calls.delete++ },
  }
  return api
}

test('reads exact private original with bounded size, actual SHA, MIME, and defensive bytes', async () => {
  const fake = bucket()
  const identity = source()
  const promise = new GalleryAdminPreviewOriginalReader(fake).read(identity)
  identity.originalSha256 = 'f'.repeat(64)
  BYTES.fill(0, 0, 0)
  const result = await promise
  assert.equal(result.kind, 'VALIDATED_PRIVATE_ORIGINAL')
  assert.deepEqual(new Uint8Array(result.bytes), BYTES)
  new Uint8Array(result.bytes).fill(0)
  assert.equal(result.source.originalSha256, sha256(BYTES))
  assert.deepEqual(fake.calls, { get: 1, arrayBuffer: 1, head: 0, put: 0, delete: 0 })
  assert.equal(JSON.stringify(result).includes('publicUrl'), false)
})

test('missing object, GET failure, and body failure fail closed without retry', async () => {
  for (const options of [{ missing: true }, { getError: true }, { bodyError: true }]) {
    const fake = bucket(options)
    await assert.rejects(new GalleryAdminPreviewOriginalReader(fake).read(source()), TypeError)
    assert.equal(fake.calls.get, 1)
  }
})

test('invalid, zero, and oversized declared size reject before arrayBuffer', async () => {
  for (const size of [NaN, 0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, 10 * 1024 * 1024 + 1]) {
    const fake = bucket({ size })
    await assert.rejects(new GalleryAdminPreviewOriginalReader(fake).read(source()), TypeError)
    assert.equal(fake.calls.arrayBuffer, 0)
  }
})

test('actual oversized or length-mismatched bodies fail closed', async () => {
  for (const options of [
    { size: BYTES.byteLength - 1 },
    { size: 1, bytes: new Uint8Array(10 * 1024 * 1024 + 1) },
  ]) await assert.rejects(new GalleryAdminPreviewOriginalReader(bucket(options)).read(source()), TypeError)
})

test('actual SHA mismatch, MIME mismatch, namespace mismatch, and metadata spoofing cannot authorize', async () => {
  await assert.rejects(new GalleryAdminPreviewOriginalReader(bucket()).read(source({ originalSha256: 'f'.repeat(64) })), TypeError)
  await assert.rejects(new GalleryAdminPreviewOriginalReader(bucket()).read(source({ originalMimeType: 'image/png' })), TypeError)
  await assert.rejects(new GalleryAdminPreviewOriginalReader(bucket()).read(source({ originalObjectKey: 'originals/arbitrary' })), TypeError)
  await assert.rejects(new GalleryAdminPreviewOriginalReader(bucket({ metadataSha: sha256(BYTES) })).read(
    source({ originalSha256: 'f'.repeat(64) }),
  ), TypeError)
})

test('missing, GET failure, and body failure produce exact source-bound sealed availability records', async () => {
  for (const [options, failureKind] of [
    [{ missing: true }, 'SOURCE_MISSING'],
    [{ getError: true }, 'SOURCE_READ_UNAVAILABLE'],
    [{ bodyError: true }, 'SOURCE_READ_UNAVAILABLE'],
  ]) {
    const reader = new GalleryAdminPreviewOriginalReader(bucket(options))
    const failure = await rejected(reader.read(source()))
    assert.equal(failure instanceof TypeError, true)
    assert.equal(reader.verifyFailure(failure), true)
    assert.deepEqual(reader.readFailure(failure), {
      failureKind,
      sourceIdentityTrusted: true,
      photoId: PHOTO_ID,
      originalObjectKey: KEY,
      originalSha256: sha256(BYTES),
      originalMimeType: 'image/webp',
    })
  }
})

test('integrity failures never become availability failures', async () => {
  const cases = [
    [bucket({ size: 0 }), source()],
    [bucket({ bodyResult: new Uint8Array(BYTES) }), source()],
    [bucket({ size: BYTES.byteLength - 1 }), source()],
    [bucket({ bytes: new Uint8Array([1, 2, 3]) }), source({ originalSha256: sha256(new Uint8Array([1, 2, 3])) })],
    [bucket(), source({ originalMimeType: 'image/png' })],
    [bucket(), source({ originalSha256: 'f'.repeat(64) })],
  ]
  for (const [fake, identity] of cases) {
    const reader = new GalleryAdminPreviewOriginalReader(fake)
    const failure = await rejected(reader.read(identity))
    assert.equal(reader.readFailure(failure).failureKind, 'SOURCE_INTEGRITY_MISMATCH')
  }
})

test('invalid context has no invented identity and object-key mismatch is explicitly untrusted', async () => {
  const invalidReader = new GalleryAdminPreviewOriginalReader(bucket())
  const invalid = await rejected(invalidReader.read({ photoId: PHOTO_ID }))
  assert.equal(invalid instanceof TypeError, true)
  assert.equal(invalidReader.verifyFailure(invalid), false)
  assert.throws(() => invalidReader.readFailure(invalid), TypeError)

  const proxyReader = new GalleryAdminPreviewOriginalReader(bucket())
  const hostile = new Proxy(source(), {
    getOwnPropertyDescriptor() { throw new Error('private') },
  })
  const proxyFailure = await rejected(proxyReader.read(hostile))
  assert.equal(proxyFailure instanceof TypeError, true)
  assert.equal(proxyReader.verifyFailure(proxyFailure), false)
  assert.throws(() => proxyReader.readFailure(proxyFailure), TypeError)

  const mismatchReader = new GalleryAdminPreviewOriginalReader(bucket())
  const mismatch = await rejected(mismatchReader.read(source({ originalObjectKey: 'originals/arbitrary' })))
  const record = mismatchReader.readFailure(mismatch)
  assert.equal(record.failureKind, 'SOURCE_IDENTITY_MISMATCH')
  assert.equal(record.sourceIdentityTrusted, false)
  assert.equal(record.photoId, PHOTO_ID)
  assert.equal(record.originalObjectKey, 'originals/arbitrary')
})

test('R2 GET is resolved and bound once during construction', async () => {
  let resolutions = 0
  let invocations = 0
  const bytes = BYTES.slice()
  const get = async function (key) {
    invocations++
    assert.equal(this, binding)
    assert.equal(key, KEY)
    return {
      size: bytes.byteLength,
      async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) },
    }
  }
  const binding = {}
  Object.defineProperty(binding, 'get', {
    get() {
      resolutions++
      if (resolutions > 1) throw new Error('property resolution must not repeat')
      return get
    },
  })
  const reader = new GalleryAdminPreviewOriginalReader(binding)
  const result = await reader.read(source())
  assert.equal(result.kind, 'VALIDATED_PRIVATE_ORIGINAL')
  assert.equal(resolutions, 1)
  assert.equal(invocations, 1)
})

test('hostile bind returning a non-callable cannot replace the genuine GET dependency', async () => {
  let bindCalls = 0
  let getCalls = 0
  const binding = {
    async get() {
      getCalls++
      assert.equal(this, binding)
      return null
    },
  }
  binding.get.bind = () => { bindCalls++; return 42 }

  const reader = new GalleryAdminPreviewOriginalReader(binding)
  const failure = await rejected(reader.read(source()))
  assert.equal(reader.readFailure(failure).failureKind, 'SOURCE_MISSING')
  assert.equal(getCalls, 1)
  assert.equal(bindCalls, 0)
})

test('hostile bind replacement callable is ignored and the genuine GET remains correctly bound', async () => {
  let bindCalls = 0
  let getCalls = 0
  let replacementCalls = 0
  const binding = {
    async get(key) {
      getCalls++
      assert.equal(this, binding)
      assert.equal(key, KEY)
      return {
        size: BYTES.byteLength,
        async arrayBuffer() {
          return BYTES.buffer.slice(BYTES.byteOffset, BYTES.byteOffset + BYTES.byteLength)
        },
      }
    },
  }
  binding.get.bind = () => {
    bindCalls++
    return async () => { replacementCalls++; return null }
  }

  const reader = new GalleryAdminPreviewOriginalReader(binding)
  const result = await reader.read(source())
  assert.equal(result.kind, 'VALIDATED_PRIVATE_ORIGINAL')
  assert.equal(getCalls, 1)
  assert.equal(replacementCalls, 0)
  assert.equal(bindCalls, 0)
})

test('hostile bind getter exceptions cannot affect construction or read classification', async () => {
  let getCalls = 0
  const binding = {
    async get() {
      getCalls++
      assert.equal(this, binding)
      return null
    },
  }
  Object.defineProperty(binding.get, 'bind', {
    get() { throw new Error('private') },
  })

  const reader = new GalleryAdminPreviewOriginalReader(binding)
  const failure = await rejected(reader.read(source()))
  assert.equal(reader.readFailure(failure).failureKind, 'SOURCE_MISSING')
  assert.equal(getCalls, 1)
})

test('constructor property-resolution failures fail closed without a sealed failure', () => {
  let resolutions = 0
  const binding = {}
  Object.defineProperty(binding, 'get', {
    get() { resolutions++; throw new Error('private') },
  })
  assert.throws(() => new GalleryAdminPreviewOriginalReader(binding), TypeError)
  assert.equal(resolutions, 1)
})

test('body method reflection failures remain unknown and missing methods remain integrity failures', async () => {
  const hostile = { size: BYTES.byteLength }
  Object.defineProperty(hostile, 'arrayBuffer', { get() { throw new Error('private') } })
  const unknownReader = new GalleryAdminPreviewOriginalReader(bucket({ object: hostile }))
  const unknown = await rejected(unknownReader.read(source()))
  assert.equal(unknownReader.readFailure(unknown).failureKind, 'UNKNOWN_FAILURE')

  const missingReader = new GalleryAdminPreviewOriginalReader(bucket({ object: { size: BYTES.byteLength } }))
  const missing = await rejected(missingReader.read(source()))
  assert.equal(missingReader.readFailure(missing).failureKind, 'SOURCE_INTEGRITY_MISMATCH')
})

test('unexpected getters and crypto failures remain UNKNOWN_FAILURE', async () => {
  const hostile = {}
  Object.defineProperty(hostile, 'size', { get() { throw new Error('private') } })
  const getterReader = new GalleryAdminPreviewOriginalReader(bucket({ object: hostile }))
  const getterFailure = await rejected(getterReader.read(source()))
  assert.equal(getterReader.readFailure(getterFailure).failureKind, 'UNKNOWN_FAILURE')

  const originalDigest = globalThis.crypto.subtle.digest
  globalThis.crypto.subtle.digest = async () => { throw new Error('private') }
  try {
    const cryptoReader = new GalleryAdminPreviewOriginalReader(bucket())
    const cryptoFailure = await rejected(cryptoReader.read(source()))
    assert.equal(cryptoReader.readFailure(cryptoFailure).failureKind, 'UNKNOWN_FAILURE')
  } finally {
    globalThis.crypto.subtle.digest = originalDigest
  }
})

test('sealed failures reject shape, Error, prototype, copy, serialization, Proxy, and cross-instance forgeries', async () => {
  const first = new GalleryAdminPreviewOriginalReader(bucket({ missing: true }))
  const second = new GalleryAdminPreviewOriginalReader(bucket())
  const genuine = await rejected(first.read(source()))
  const candidates = [
    { kind: genuine.kind },
    new TypeError(genuine.message),
    Object.assign(Object.create(Object.getPrototypeOf(genuine)), { kind: genuine.kind }),
    { ...genuine },
    JSON.parse(JSON.stringify(genuine)),
    new Proxy(genuine, {}),
  ]
  for (const candidate of candidates) {
    assert.equal(first.verifyFailure(candidate), false)
    assert.throws(() => first.readFailure(candidate), TypeError)
  }
  assert.equal(second.verifyFailure(genuine), false)
  assert.throws(() => second.readFailure(genuine), TypeError)
})

test('failure snapshots are immutable, defensive, and cannot be forged through message or code', async () => {
  const identity = source()
  const reader = new GalleryAdminPreviewOriginalReader(bucket({ missing: true }))
  const promise = reader.read(identity)
  identity.originalObjectKey = 'forged'
  const failure = await rejected(promise)
  assert.equal(Object.isFrozen(failure), true)
  const first = reader.readFailure(failure)
  assert.equal(Object.isFrozen(first), true)
  assert.equal(first.originalObjectKey, KEY)
  assert.throws(() => { first.failureKind = 'SOURCE_READ_UNAVAILABLE' }, TypeError)
  assert.equal(reader.readFailure(failure).failureKind, 'SOURCE_MISSING')
  assert.equal(reader.verifyFailure(Object.assign(new TypeError(failure.message), {
    name: failure.name, code: 'SOURCE_MISSING', kind: failure.kind,
  })), false)
})

test('sealed failure paths never retry or perform put, delete, or head operations', async () => {
  const fake = bucket({ missing: true })
  const reader = new GalleryAdminPreviewOriginalReader(fake)
  await rejected(reader.read(source()))
  assert.deepEqual(fake.calls, { get: 1, arrayBuffer: 0, head: 0, put: 0, delete: 0 })
})

async function rejected(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  assert.fail('Expected promise to reject.')
}

function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex') }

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
