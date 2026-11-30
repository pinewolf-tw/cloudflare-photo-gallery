import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createGalleryAdminPreviewProcessingEvidence,
  isGalleryAdminPreviewProcessingEvidence,
  readGalleryAdminPreviewProcessingEvidenceBytes,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewProcessingEvidence.ts'

const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const ATTEMPT_ID = 'attempt_123e4567-e89b-42d3-a456-426614174003'
const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)

function validInput(overrides = {}) {
  const bytes = webpLossless(320, 240)
  return {
    claim: {
      photoId: PHOTO_ID,
      expectedCreatedAt: '2026-10-25T01:00:00.000Z',
      attemptId: ATTEMPT_ID,
      exactObjectKey: `admin-preview/${PHOTO_ID}/v2/${ATTEMPT_ID}/preview.webp`,
      claimedSourceSha256: SHA_A,
      updatedAt: '2026-10-25T01:01:00.000Z',
    },
    version: 2,
    revision: 1,
    processing: {
      source: {
        detectedMimeType: 'image/jpeg', width: 1600, height: 1200,
        orientation: 1, isAnimated: false, sha256: SHA_A,
      },
      metadataStripped: true,
      thumbnail: { bytes, mimeType: 'image/webp', width: 320, height: 240 },
    },
    ...overrides,
  }
}

test('creates exact immutable processing evidence and defensive bytes capability', async () => {
  const input = validInput()
  const original = Uint8Array.from(input.processing.thumbnail.bytes)
  const promise = createGalleryAdminPreviewProcessingEvidence(input)
  input.claim.attemptId = 'attempt_zzzzzzzzzzzzzzzzzzzzzzzzzz'
  input.processing.source.sha256 = SHA_B
  input.processing.thumbnail.bytes.fill(0)
  const evidence = await promise
  assert.equal(evidence.attemptId, ATTEMPT_ID)
  assert.equal(evidence.verifiedSourceSha256, SHA_A)
  assert.equal(evidence.thumbnail.byteLength, original.byteLength)
  assert.equal(evidence.thumbnail.validationScope, 'CONTAINER_HEADER_AND_METADATA_ONLY')
  assert(Object.isFrozen(evidence) && Object.isFrozen(evidence.source) && Object.isFrozen(evidence.thumbnail))
  assert(isGalleryAdminPreviewProcessingEvidence(evidence))
  const first = new Uint8Array(readGalleryAdminPreviewProcessingEvidenceBytes(evidence))
  assert.deepEqual(first, original)
  first.fill(0)
  await Promise.resolve()
  assert.deepEqual(new Uint8Array(readGalleryAdminPreviewProcessingEvidenceBytes(evidence)), original)
})

test('rejects invalid claim identity, version, revision, key, and SHA binding', async () => {
  const cases = [
    validInput({ claim: { ...validInput().claim, photoId: 'bad' } }),
    validInput({ claim: { ...validInput().claim, attemptId: 'bad' } }),
    validInput({ version: 1 }),
    validInput({ revision: 0 }),
    validInput({ claim: { ...validInput().claim, exactObjectKey: 'admin-preview/wrong.webp' } }),
    validInput({ claim: { ...validInput().claim, claimedSourceSha256: SHA_B } }),
    validInput({ processing: { ...validInput().processing, source: { ...validInput().processing.source, sha256: SHA_B } } }),
  ]
  for (const value of cases) await assert.rejects(createGalleryAdminPreviewProcessingEvidence(value), TypeError)
})

test('rejects wrong MIME, byte length, dimensions, and byte/metadata mismatch', async () => {
  const base = validInput()
  const cases = [
    validInput({ processing: { ...base.processing, thumbnail: { ...base.processing.thumbnail, mimeType: 'image/png' } } }),
    validInput({ processing: { ...base.processing, thumbnail: { ...base.processing.thumbnail, bytes: new Uint8Array() } } }),
    validInput({ processing: { ...base.processing, thumbnail: { ...base.processing.thumbnail, bytes: new Uint8Array(4 * 1024 * 1024 + 1) } } }),
    validInput({ processing: { ...base.processing, thumbnail: { ...base.processing.thumbnail, width: 0 } } }),
    validInput({ processing: { ...base.processing, thumbnail: { ...base.processing.thumbnail, width: 481 } } }),
    validInput({ processing: { ...base.processing, thumbnail: { ...base.processing.thumbnail, width: 319 } } }),
  ]
  for (const value of cases) await assert.rejects(createGalleryAdminPreviewProcessingEvidence(value))
})

test('rejects animated WebP and EXIF, XMP, ICCP, or unknown chunks', async () => {
  const metadataChunks = ['EXIF', 'XMP ', 'ICCP', 'JUNK']
  const cases = [animatedWebP(), ...metadataChunks.map((type) => webpWithChunk(type))]
  for (const bytes of cases) {
    const input = validInput()
    input.processing.thumbnail.bytes = bytes
    await assert.rejects(createGalleryAdminPreviewProcessingEvidence(input))
  }
})

test('rejects accessors, symbols, extra keys, abnormal prototypes, and missing properties', async () => {
  const accessor = validInput()
  Object.defineProperty(accessor.claim, 'photoId', { enumerable: true, get: () => PHOTO_ID })
  const symbol = validInput()
  symbol.processing[Symbol('x')] = true
  const extra = validInput()
  extra.processing.thumbnail.extra = true
  const abnormal = validInput()
  Object.setPrototypeOf(abnormal.processing.source, { inherited: true })
  const missing = validInput()
  delete missing.processing.metadataStripped
  for (const value of [accessor, symbol, extra, abnormal, missing]) {
    await assert.rejects(createGalleryAdminPreviewProcessingEvidence(value), TypeError)
  }
})

test('throwing reflection proxies fail closed before asynchronous inspection', async () => {
  let reflected = false
  const proxy = new Proxy(validInput(), {
    ownKeys() { reflected = true; throw new Error('hostile') },
  })
  await assert.rejects(createGalleryAdminPreviewProcessingEvidence(proxy), TypeError)
  assert.equal(reflected, true)
})

test('descriptor snapshots never invoke non-throwing Proxy property getters', async () => {
  for (const nestedKey of ['claim', 'source', 'thumbnail']) {
    const input = validInput()
    const target = nestedKey === 'claim'
      ? input.claim
      : nestedKey === 'source' ? input.processing.source : input.processing.thumbnail
    let getterReads = 0
    const proxy = new Proxy(target, {
      get(object, property, receiver) {
        getterReads++
        if (property === 'photoId') return 'NOT_CANONICAL'
        if (property === 'attemptId') return 'attempt_NOT_CANONICAL'
        if (property === 'sha256' || property === 'claimedSourceSha256') return SHA_B
        return Reflect.get(object, property, receiver)
      },
    })
    if (nestedKey === 'claim') input.claim = proxy
    else input.processing[nestedKey] = proxy
    const evidence = await createGalleryAdminPreviewProcessingEvidence(input)
    assert.equal(getterReads, 0)
    assert.equal(evidence.photoId, PHOTO_ID)
    assert.equal(evidence.attemptId, ATTEMPT_ID)
    assert.equal(evidence.claimedSourceSha256, SHA_A)
    assert.equal(evidence.verifiedSourceSha256, SHA_A)
  }
})

test('structurally forged evidence has no bytes capability', () => {
  const forged = Object.freeze({ kind: 'VALIDATED_PROCESSING_EVIDENCE' })
  assert.equal(isGalleryAdminPreviewProcessingEvidence(forged), false)
  assert.throws(() => readGalleryAdminPreviewProcessingEvidenceBytes(forged), TypeError)
})

test('derived, serialized, cloned, proxied, and prototype-modified objects lack capability', async () => {
  const evidence = await createGalleryAdminPreviewProcessingEvidence(validInput())
  const candidates = [
    Object.create(evidence),
    { ...evidence },
    JSON.parse(JSON.stringify(evidence)),
    new Proxy(evidence, {}),
    Object.assign(Object.create(null), evidence),
    { has: () => true, get: () => new Uint8Array([1]) },
  ]
  if (typeof structuredClone === 'function') candidates.push(structuredClone(evidence))
  for (const candidate of candidates) {
    assert.equal(isGalleryAdminPreviewProcessingEvidence(candidate), false)
    assert.throws(() => readGalleryAdminPreviewProcessingEvidenceBytes(candidate), TypeError)
  }
})

test('header-only or malformed compressed payload is never described as fully decoded', async () => {
  for (const bytes of [webpLossless(1, 1), webpLosslessWithGarbage(1, 1)]) {
    const input = validInput()
    input.processing.thumbnail = { bytes, mimeType: 'image/webp', width: 1, height: 1 }
    const evidence = await createGalleryAdminPreviewProcessingEvidence(input)
    assert.equal(evidence.thumbnail.validationScope, 'CONTAINER_HEADER_AND_METADATA_ONLY')
    assert.equal(Object.hasOwn(evidence.thumbnail, 'fullyDecoded'), false)
    assert.equal(Object.hasOwn(evidence, 'trustedImageWorkerProvenance'), false)
  }
})

test('rejects invalid VP8X, ALPH, duplicate image, and allowed-chunk combinations', async () => {
  const vp8xAlpha = vp8xChunk(320, 240, 0x10)
  const invalidContainers = [
    riffWebP([riffChunk('ALPH', Uint8Array.of(0)), vp8xAlpha, riffChunk('VP8 ', vp8Payload(320, 240))]),
    riffWebP([vp8xAlpha, riffChunk('VP8 ', vp8Payload(320, 240)), riffChunk('ALPH', Uint8Array.of(0))]),
    riffWebP([vp8xAlpha, riffChunk('ALPH', Uint8Array.of(0)), riffChunk('VP8L', webpPayload(320, 240))]),
    riffWebP([riffChunk('VP8L', webpPayload(320, 240)), riffChunk('VP8L', webpPayload(320, 240))]),
  ]
  for (const bytes of invalidContainers) {
    const input = validInput()
    input.processing.thumbnail.bytes = bytes
    await assert.rejects(createGalleryAdminPreviewProcessingEvidence(input))
  }
})

test('evidence grants no R2, READY, cleanup, retry, URL, or fallback authority', async () => {
  const evidence = await createGalleryAdminPreviewProcessingEvidence(validInput())
  const keys = JSON.stringify(evidence).toLowerCase()
  for (const forbidden of ['r2', 'put', 'ready', 'cleanup', 'retry', 'url', 'fallback']) {
    assert.equal(keys.includes(forbidden), false)
  }
})

function webpLossless(width, height) {
  const widthMinusOne = width - 1
  const heightMinusOne = height - 1
  const payload = Uint8Array.of(
    0x2f,
    widthMinusOne & 0xff,
    ((widthMinusOne >> 8) & 0x3f) | ((heightMinusOne & 0x03) << 6),
    (heightMinusOne >> 2) & 0xff,
    (heightMinusOne >> 10) & 0x0f,
  )
  return riffWebP([riffChunk('VP8L', payload)])
}

function webpLosslessWithGarbage(width, height) {
  const payload = new Uint8Array(webpPayload(width, height).length + 3)
  payload.set(webpPayload(width, height))
  payload.set([0xff, 0xff, 0xff], payload.length - 3)
  return riffWebP([riffChunk('VP8L', payload)])
}

function webpWithChunk(type) {
  return riffWebP([riffChunk(type, Uint8Array.of(1)), riffChunk('VP8L', webpPayload(320, 240))])
}

function animatedWebP() {
  const extended = new Uint8Array(10)
  extended[0] = 0x02
  return riffWebP([riffChunk('VP8X', extended), riffChunk('VP8L', webpPayload(320, 240))])
}

function vp8xChunk(width, height, flags = 0) {
  const payload = new Uint8Array(10)
  payload[0] = flags
  writeU24LE(payload, 4, width - 1)
  writeU24LE(payload, 7, height - 1)
  return riffChunk('VP8X', payload)
}

function vp8Payload(width, height) {
  const payload = new Uint8Array(10)
  payload.set([0x9d, 0x01, 0x2a], 3)
  payload[6] = width & 0xff
  payload[7] = (width >> 8) & 0x3f
  payload[8] = height & 0xff
  payload[9] = (height >> 8) & 0x3f
  return payload
}

function webpPayload(width, height) {
  const widthMinusOne = width - 1
  const heightMinusOne = height - 1
  return Uint8Array.of(
    0x2f, widthMinusOne & 0xff,
    ((widthMinusOne >> 8) & 0x3f) | ((heightMinusOne & 0x03) << 6),
    (heightMinusOne >> 2) & 0xff, (heightMinusOne >> 10) & 0x0f,
  )
}

function riffChunk(type, payload) {
  const output = new Uint8Array(8 + payload.length + (payload.length % 2))
  writeAscii(output, 0, type)
  writeU32LE(output, 4, payload.length)
  output.set(payload, 8)
  return output
}

function riffWebP(chunks) {
  const bodyLength = 4 + chunks.reduce((total, chunk) => total + chunk.length, 0)
  const output = new Uint8Array(8 + bodyLength)
  writeAscii(output, 0, 'RIFF')
  writeU32LE(output, 4, bodyLength)
  writeAscii(output, 8, 'WEBP')
  let offset = 12
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.length }
  return output
}

function writeAscii(bytes, offset, value) {
  for (let index = 0; index < value.length; index++) bytes[offset + index] = value.charCodeAt(index)
}

function writeU32LE(bytes, offset, value) {
  bytes[offset] = value & 0xff
  bytes[offset + 1] = (value >> 8) & 0xff
  bytes[offset + 2] = (value >> 16) & 0xff
  bytes[offset + 3] = (value >>> 24) & 0xff
}

function writeU24LE(bytes, offset, value) {
  bytes[offset] = value & 0xff
  bytes[offset + 1] = (value >> 8) & 0xff
  bytes[offset + 2] = (value >> 16) & 0xff
}
