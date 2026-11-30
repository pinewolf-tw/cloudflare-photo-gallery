import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  GALLERY_IMAGE_WORKER_MAX_RESPONSE_BYTES,
  GALLERY_IMAGE_WORKER_MAX_VALIDATION_RESPONSE_BYTES,
  GalleryImageWorkerClient,
  GalleryImageWorkerClientError,
} from '../gallery-preview/functions/_lib/galleryImageWorkerClient.ts'

const REQUEST_ID = 'client_request_0001'
const PHOTOGRAPHER = '林美光・イーレイ © Gallery 測試'
const SOURCE = webpLossless(600, 800)

test('validate sends the fixed exact request and accepts verified JSON metadata', async () => {
  const fetcher = new MockFetcher(async (request) => {
    assert.equal(request.url, 'https://gallery-image.internal/internal/gallery-image/validate/v1')
    assert.equal(request.method, 'POST')
    const form = await request.formData()
    assert.deepEqual([...form.keys()].sort(), [
      'declared_mime_type', 'image', 'original_filename', 'protocol_version', 'request_id',
    ])
    assert.equal(form.has('photographer_name'), false)
    assert.equal(form.get('protocol_version'), '1')
    assert.equal(form.get('request_id'), REQUEST_ID)
    const image = form.get('image')
    assert.ok(image instanceof File)
    assert.deepEqual(new Uint8Array(await image.arrayBuffer()), SOURCE)
    return validationResponse()
  })

  const result = await client(fetcher).validate(validateRequest())
  assert.equal(fetcher.calls.length, 1)
  assert.deepEqual(result, {
    detectedMimeType: 'image/webp', width: 600, height: 800, orientation: 1,
    isAnimated: false, sha256: sha256(SOURCE),
  })
})

test('validate rejects invalid request IDs and unsafe local image content before Fetcher', async () => {
  const fetcher = new MockFetcher(() => validationResponse())
  await rejectsCode(client(fetcher).validate(validateRequest({ requestId: 'short' })), 'INVALID_REQUEST')
  await rejectsCode(client(fetcher).validate(validateRequest({
    input: { bytes: new Uint8Array([1, 2, 3]).buffer, declaredMimeType: 'image/jpeg', originalFilename: 'bad.jpg' },
  })), 'INVALID_SOURCE')
  await rejectsCode(client(fetcher).validate(validateRequest({
    input: { ...validateRequest().input, declaredMimeType: 'image/jpeg' },
  })), 'INVALID_SOURCE')
  assert.equal(fetcher.calls.length, 0)
})

test('validate maps disabled, non-200, and Fetcher failures to safe errors', async () => {
  await rejectsCode(client(new MockFetcher(() => new Response('SECRET', { status: 503 }))).validate(validateRequest()), 'PROCESSING_DISABLED')
  await rejectsCode(client(new MockFetcher(() => new Response('SECRET', { status: 422 }))).validate(validateRequest()), 'WORKER_REJECTED')
  await assert.rejects(
    client(new MockFetcher(() => { throw new Error('SECRET downstream failure') })).validate(validateRequest()),
    (error) => error instanceof GalleryImageWorkerClientError
      && error.code === 'WORKER_UNAVAILABLE'
      && !error.message.includes('SECRET'),
  )
})

test('validate requires JSON and rejects malformed or duplicate-key JSON', async () => {
  await rejectsCode(client(new MockFetcher(() => new Response('{}', {
    headers: { 'content-type': 'text/plain' },
  }))).validate(validateRequest()), 'INVALID_WORKER_RESPONSE')
  await rejectsCode(client(new MockFetcher(() => new Response('{broken', {
    headers: { 'content-type': 'application/json' },
  }))).validate(validateRequest()), 'INVALID_WORKER_RESPONSE')
  const duplicate = `{"protocolVersion":"1","protocolVersion":"1","requestId":"${REQUEST_ID}","source":{},"validation":{}}`
  await rejectsCode(client(new MockFetcher(() => new Response(duplicate, {
    headers: { 'content-type': 'application/json' },
  }))).validate(validateRequest()), 'INVALID_WORKER_RESPONSE')
})

test('validate enforces declared and streamed 16 KiB response limits', async () => {
  const declared = validationResponse()
  declared.headers.set('content-length', String(GALLERY_IMAGE_WORKER_MAX_VALIDATION_RESPONSE_BYTES + 1))
  await rejectsCode(client(new MockFetcher(() => declared)).validate(validateRequest()), 'RESPONSE_TOO_LARGE')

  const chunk = new Uint8Array(4_096)
  let sent = 0
  const streamed = new Response(new ReadableStream({
    pull(controller) {
      if (sent++ < 5) controller.enqueue(chunk)
      else controller.close()
    },
  }), { headers: { 'content-type': 'application/json' } })
  await rejectsCode(client(new MockFetcher(() => streamed)).validate(validateRequest()), 'RESPONSE_TOO_LARGE')
})

test('validate rejects protocol, request ID, and exact-schema violations', async () => {
  await rejectsCode(client(new MockFetcher(() => validationResponse({ protocolVersion: '2' }))).validate(validateRequest()), 'PROTOCOL_MISMATCH')
  await rejectsCode(client(new MockFetcher(() => validationResponse({ requestId: 'different_request_1' }))).validate(validateRequest()), 'PROTOCOL_MISMATCH')
  await rejectsCode(client(new MockFetcher(() => validationResponse({ omit: 'validation' }))).validate(validateRequest()), 'INVALID_WORKER_RESPONSE')
  await rejectsCode(client(new MockFetcher(() => validationResponse({ unexpected: true }))).validate(validateRequest()), 'INVALID_WORKER_RESPONSE')
  await rejectsCode(client(new MockFetcher(() => validationResponse({ source: { unexpected: true } }))).validate(validateRequest()), 'INVALID_WORKER_RESPONSE')
  await rejectsCode(client(new MockFetcher(() => validationResponse({ validation: { unexpected: true } }))).validate(validateRequest()), 'INVALID_WORKER_RESPONSE')
})

test('validate rejects mismatched source identity and animation metadata', async () => {
  for (const source of [
    { detectedMimeType: 'image/png' },
    { width: 601 },
    { height: 801 },
    { orientation: 2 },
    { sha256: '0'.repeat(64) },
  ]) {
    await rejectsCode(client(new MockFetcher(() => validationResponse({ source }))).validate(validateRequest()), 'SOURCE_MISMATCH')
  }
  await rejectsCode(client(new MockFetcher(() => validationResponse({ source: { isAnimated: true } }))).validate(validateRequest()), 'INVALID_WORKER_RESPONSE')
})

test('validate requires the fixed decoder and probe format and rejects image output fields', async () => {
  await rejectsCode(client(new MockFetcher(() => validationResponse({ validation: { decoder: 'other' } }))).validate(validateRequest()), 'INVALID_WORKER_RESPONSE')
  await rejectsCode(client(new MockFetcher(() => validationResponse({ validation: { probeFormat: 'image/png' } }))).validate(validateRequest()), 'INVALID_WORKER_RESPONSE')
  await rejectsCode(client(new MockFetcher(() => validationResponse({ display: 'forbidden-image-output' }))).validate(validateRequest()), 'INVALID_WORKER_RESPONSE')
})

test('process sends the fixed protocol request and accepts a fully verified multipart response', async () => {
  const fetcher = new MockFetcher(async (request) => {
    assert.equal(request.url, 'https://gallery-image.internal/internal/gallery-image/process/v1')
    assert.equal(request.method, 'POST')
    const form = await request.formData()
    assert.deepEqual([...form.keys()].sort(), [
      'declared_mime_type', 'image', 'original_filename', 'photographer_name', 'protocol_version', 'request_id',
    ])
    assert.equal(form.get('protocol_version'), '1')
    assert.equal(form.get('request_id'), REQUEST_ID)
    assert.equal(form.get('photographer_name'), PHOTOGRAPHER)
    const image = form.get('image')
    assert.ok(image instanceof File)
    assert.deepEqual(new Uint8Array(await image.arrayBuffer()), SOURCE)
    return successResponse()
  })

  const result = await client(fetcher).process(processRequest())
  assert.equal(fetcher.calls.length, 1)
  assert.equal(result.metadataStripped, true)
  assert.equal(result.watermarkText, `© ${PHOTOGRAPHER} | Photo Gallery`)
  assert.deepEqual({ width: result.display.width, height: result.display.height }, { width: 600, height: 800 })
  assert.deepEqual({ width: result.thumbnail.width, height: result.thumbnail.height }, { width: 360, height: 480 })
  assert.equal(result.source.sha256, sha256(SOURCE))
})

test('process accepts the unified photographer-name Unicode boundaries without normalization', async () => {
  const validNames = [
    'ASCII Photographer',
    '中文攝影者',
    '日本語フォトグラファー',
    '匿名',
    '📷',
    'A'.repeat(100),
    '📷'.repeat(100),
  ]
  for (const photographerName of validNames) {
    const fetcher = new MockFetcher(async (request) => {
      const form = await request.formData()
      assert.equal(form.get('photographer_name'), photographerName)
      return successResponse({ photographerName })
    })
    const result = await client(fetcher).process(processRequest({ photographerName }))
    assert.equal(result.watermarkText, `© ${photographerName} | Photo Gallery`)
    assert.equal(fetcher.calls.length, 1)
  }
})

test('processing-disabled and other downstream statuses fail with safe client errors', async () => {
  await rejectsCode(client(new MockFetcher(() => new Response('SECRET', { status: 503 }))).process(processRequest()), 'PROCESSING_DISABLED')
  await rejectsCode(client(new MockFetcher(() => new Response('SECRET', { status: 422 }))).process(processRequest()), 'WORKER_REJECTED')
})

test('fetch failures do not expose downstream exception text or original bytes', async () => {
  const secret = 'SECRET downstream binding failure'
  await assert.rejects(
    client(new MockFetcher(() => { throw new Error(secret) })).process(processRequest()),
    (error) => error instanceof GalleryImageWorkerClientError
      && error.code === 'WORKER_UNAVAILABLE'
      && !error.message.includes(secret)
      && !error.message.includes('RIFF'),
  )
})

test('non-multipart and malformed multipart responses fail closed', async () => {
  await rejectsCode(client(new MockFetcher(() => Response.json({ ok: true }))).process(processRequest()), 'INVALID_WORKER_RESPONSE')
  const malformed = new Response('broken', { headers: { 'content-type': 'multipart/form-data; boundary=broken' } })
  await rejectsCode(client(new MockFetcher(() => malformed)).process(processRequest()), 'INVALID_WORKER_RESPONSE')
})

test('missing, duplicate, and unexpected multipart fields are rejected', async () => {
  await rejectsCode(client(new MockFetcher(() => successResponse({ omit: 'thumbnail' }))).process(processRequest()), 'INVALID_WORKER_RESPONSE')
  await rejectsCode(client(new MockFetcher(() => successResponse({ duplicate: 'display' }))).process(processRequest()), 'INVALID_WORKER_RESPONSE')
  await rejectsCode(client(new MockFetcher(() => successResponse({ extra: true }))).process(processRequest()), 'INVALID_WORKER_RESPONSE')
})

test('protocol version and request ID mismatches are rejected', async () => {
  await rejectsCode(client(new MockFetcher(() => successResponse({ metadata: { protocolVersion: '2' } }))).process(processRequest()), 'PROTOCOL_MISMATCH')
  await rejectsCode(client(new MockFetcher(() => successResponse({ metadata: { requestId: 'different_request_1' } }))).process(processRequest()), 'PROTOCOL_MISMATCH')
})

test('metadata schema rejects unknown keys and malformed nested values', async () => {
  await rejectsCode(client(new MockFetcher(() => successResponse({ metadata: { unexpected: true } }))).process(processRequest()), 'INVALID_WORKER_RESPONSE')
  await rejectsCode(client(new MockFetcher(() => successResponse({ source: { orientation: 9 } }))).process(processRequest()), 'INVALID_WORKER_RESPONSE')
  await rejectsCode(client(new MockFetcher(() => successResponse({ displayMetadata: { mimeType: 'image/png' } }))).process(processRequest()), 'INVALID_WORKER_RESPONSE')
})

test('source hash, source dimensions, and watermark must match the exact request', async () => {
  await rejectsCode(client(new MockFetcher(() => successResponse({ source: { sha256: '0'.repeat(64) } }))).process(processRequest()), 'SOURCE_MISMATCH')
  await rejectsCode(client(new MockFetcher(() => successResponse({ source: { width: 601 } }))).process(processRequest()), 'SOURCE_MISMATCH')
  await rejectsCode(client(new MockFetcher(() => successResponse({ metadata: { watermarkText: '© attacker' } }))).process(processRequest()), 'WATERMARK_MISMATCH')
})

test('derivative type, filename, actual dimensions, and metadata dimensions are verified', async () => {
  await rejectsCode(client(new MockFetcher(() => successResponse({ displayType: 'image/png' }))).process(processRequest()), 'INVALID_DERIVATIVE')
  await rejectsCode(client(new MockFetcher(() => successResponse({ displayFilename: 'wrong.webp' }))).process(processRequest()), 'INVALID_DERIVATIVE')
  await rejectsCode(client(new MockFetcher(() => successResponse({ display: webpLossless(599, 800) }))).process(processRequest()), 'DERIVATIVE_MISMATCH')
  await rejectsCode(client(new MockFetcher(() => successResponse({ thumbnailMetadata: { width: 359 } }))).process(processRequest()), 'DERIVATIVE_MISMATCH')
})

test('animated WebP output is rejected by the existing header inspector', async () => {
  await rejectsCode(client(new MockFetcher(() => successResponse({ display: animatedWebP(600, 800) }))).process(processRequest()), 'INVALID_WORKER_RESPONSE')
})

for (const metadataChunk of ['EXIF', 'XMP ', 'ICCP']) {
  test(`WebP ${metadataChunk.trim()} metadata chunk is rejected`, async () => {
    const display = webpLossless(600, 800, [riffChunk(metadataChunk, Uint8Array.of(1, 2, 3, 4))])
    await assert.rejects(client(new MockFetcher(() => successResponse({ display }))).process(processRequest()),
      (error) => error.code === 'DERIVATIVE_METADATA_PRESENT'
        && error.workerStatus === 200 && error.derivative === 'display'
        && error.metadata === (metadataChunk === 'ICCP' ? 'ICC' : metadataChunk.trim()))
  })
}

test('VP8X metadata feature flags are rejected even without metadata chunks', async () => {
  await rejectsCode(client(new MockFetcher(() => successResponse({ display: extendedWebPWithMetadataFlag(600, 800) }))).process(processRequest()), 'DERIVATIVE_METADATA_PRESENT')
})

test('declared and streamed response size limits fail closed', async () => {
  const declared = successResponse()
  declared.headers.set('content-length', String(GALLERY_IMAGE_WORKER_MAX_RESPONSE_BYTES + 1))
  await rejectsCode(client(new MockFetcher(() => declared)).process(processRequest()), 'RESPONSE_TOO_LARGE')

  const chunk = new Uint8Array(1024 * 1024)
  let sent = 0
  const streamed = new Response(new ReadableStream({
    pull(controller) {
      if (sent++ <= 25) controller.enqueue(chunk)
      else controller.close()
    },
  }), { headers: { 'content-type': 'multipart/form-data; boundary=safe' } })
  await rejectsCode(client(new MockFetcher(() => streamed)).process(processRequest()), 'RESPONSE_TOO_LARGE')
})

test('invalid local input is rejected before the Fetcher is called', async () => {
  const fetcher = new MockFetcher(() => successResponse())
  await rejectsCode(client(fetcher).process(processRequest({ requestId: 'short' })), 'INVALID_REQUEST')
  for (const photographerName of [
    '',
    '   ',
    ' padded ',
    'bad\u0000name',
    '\ud800',
    '\udc00',
    'A'.repeat(101),
    '📷'.repeat(101),
    123,
  ]) {
    await rejectsCode(client(fetcher).process(processRequest({ photographerName })), 'INVALID_REQUEST')
  }
  assert.equal(fetcher.calls.length, 0)
})

class MockFetcher {
  calls = []

  constructor(handler) {
    this.handler = handler
  }

  async fetch(request) {
    this.calls.push(request)
    return this.handler(request)
  }
}

function client(fetcher) {
  return new GalleryImageWorkerClient(fetcher)
}

function processRequest(overrides = {}) {
  return {
    requestId: REQUEST_ID,
    photographerName: PHOTOGRAPHER,
    input: {
      bytes: SOURCE.buffer.slice(SOURCE.byteOffset, SOURCE.byteOffset + SOURCE.byteLength),
      declaredMimeType: 'image/webp',
      originalFilename: 'synthetic.webp',
    },
    ...overrides,
  }
}

function validateRequest(overrides = {}) {
  return {
    requestId: REQUEST_ID,
    input: {
      bytes: SOURCE.buffer.slice(SOURCE.byteOffset, SOURCE.byteOffset + SOURCE.byteLength),
      declaredMimeType: 'image/webp',
      originalFilename: 'synthetic.webp',
    },
    ...overrides,
  }
}

function validationResponse(options = {}) {
  const source = {
    detectedMimeType: 'image/webp', width: 600, height: 800, orientation: 1,
    isAnimated: false, sha256: sha256(SOURCE),
    ...(options.source ?? {}),
  }
  const validation = {
    decoder: 'cloudflare-images', probeFormat: 'image/webp',
    ...(options.validation ?? {}),
  }
  const body = {
    protocolVersion: '1', requestId: REQUEST_ID, source, validation,
    ...(options.protocolVersion === undefined ? {} : { protocolVersion: options.protocolVersion }),
    ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
    ...(options.unexpected ? { unexpected: true } : {}),
    ...(options.display === undefined ? {} : { display: options.display }),
  }
  if (options.omit) delete body[options.omit]
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function successResponse(options = {}) {
  const display = options.display ?? webpLossless(600, 800)
  const thumbnail = options.thumbnail ?? webpLossless(360, 480)
  const source = {
    detectedMimeType: 'image/webp', width: 600, height: 800, orientation: 1, sha256: sha256(SOURCE),
    ...(options.source ?? {}),
  }
  const metadata = {
    protocolVersion: '1',
    requestId: REQUEST_ID,
    source,
    watermarkText: `© ${options.photographerName ?? PHOTOGRAPHER} | Photo Gallery`,
    display: { mimeType: 'image/webp', width: 600, height: 800, ...(options.displayMetadata ?? {}) },
    thumbnail: { mimeType: 'image/webp', width: 360, height: 480, ...(options.thumbnailMetadata ?? {}) },
    ...(options.metadata ?? {}),
  }
  const form = new FormData()
  form.set('metadata', JSON.stringify(metadata))
  form.set('display', new Blob([display], { type: options.displayType ?? 'image/webp' }), options.displayFilename ?? 'display.webp')
  form.set('thumbnail', new Blob([thumbnail], { type: 'image/webp' }), 'thumbnail.webp')
  if (options.omit) form.delete(options.omit)
  if (options.duplicate) form.append(options.duplicate, new Blob([display], { type: 'image/webp' }), 'duplicate.webp')
  if (options.extra) form.set('unexpected', 'value')
  return new Response(form, { status: 200, headers: { 'cache-control': 'no-store' } })
}

async function rejectsCode(promise, code) {
  await assert.rejects(
    promise,
    (error) => error instanceof GalleryImageWorkerClientError && error.code === code,
  )
}

function webpLossless(width, height, extraChunks = []) {
  const w = width - 1
  const h = height - 1
  const payload = Uint8Array.of(0x2f, w & 255, ((w >>> 8) & 0x3f) | ((h & 3) << 6), (h >>> 2) & 255, (h >>> 10) & 15)
  return riffWebP([riffChunk('VP8L', payload), ...extraChunks])
}

function animatedWebP(width, height) {
  const flags = 0x02
  const vp8x = vp8xPayload(width, height, flags)
  return riffWebP([riffChunk('VP8X', vp8x), riffChunk('ANIM', new Uint8Array(6)), riffChunk('ANMF', new Uint8Array(16))])
}

function extendedWebPWithMetadataFlag(width, height) {
  const vp8x = vp8xPayload(width, height, 0x08)
  const w = width - 1
  const h = height - 1
  const image = Uint8Array.of(0x2f, w & 255, ((w >>> 8) & 0x3f) | ((h & 3) << 6), (h >>> 2) & 255, (h >>> 10) & 15)
  return riffWebP([riffChunk('VP8X', vp8x), riffChunk('VP8L', image)])
}

function vp8xPayload(width, height, flags) {
  const w = width - 1
  const h = height - 1
  return Uint8Array.of(flags, 0, 0, 0, w & 255, (w >>> 8) & 255, (w >>> 16) & 255, h & 255, (h >>> 8) & 255, (h >>> 16) & 255)
}

function riffWebP(chunks) {
  const body = concat(new TextEncoder().encode('WEBP'), ...chunks)
  const result = concat(new TextEncoder().encode('RIFF'), new Uint8Array(4), body)
  writeU32LE(result, 4, body.length)
  return result
}

function riffChunk(type, data) {
  const result = new Uint8Array(8 + data.length + (data.length % 2))
  result.set(new TextEncoder().encode(type))
  writeU32LE(result, 4, data.length)
  result.set(data, 8)
  return result
}

function concat(...parts) {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result
}

function writeU32LE(bytes, offset, value) {
  bytes.set([value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255], offset)
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}
