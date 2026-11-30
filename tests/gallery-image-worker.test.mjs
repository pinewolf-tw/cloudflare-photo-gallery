import assert from 'node:assert/strict'
import test from 'node:test'
import { handleGalleryImageWorkerRequest } from '../gallery-image-worker/src/index.ts'
import {
  GalleryImageRequestError,
  parseGalleryImageRequest,
} from '../gallery-image-worker/src/requestValidation.ts'
import {
  GALLERY_IMAGE_MAX_FILE_BYTES,
  GALLERY_IMAGE_MAX_REQUEST_BYTES,
  GALLERY_IMAGE_PROCESS_PATH,
  GALLERY_IMAGE_VALIDATE_PATH,
} from '../gallery-image-worker/src/protocol.ts'

const ENDPOINT = `https://worker.invalid${GALLERY_IMAGE_PROCESS_PATH}`
const VALIDATE_ENDPOINT = `https://worker.invalid${GALLERY_IMAGE_VALIDATE_PATH}`
const FONT_URL = 'https://assets.example.test/fonts/gallery-cjk.woff2'
const REQUEST_ID = 'request_1234567890'

test('validate-only returns verified JSON source metadata without derivatives or watermark work', async () => {
  const images = new MockImagesBinding()
  const probe = images.queueChunkedOutput([webpLossless(2, 1).subarray(0, 10), webpLossless(2, 1).subarray(10)])
  const response = await handleGalleryImageWorkerRequest(
    makeValidateRequest({ image: png(120, 60) }),
    enabledEnv(images),
  )

  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /^application\/json;/)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const body = await response.json()
  assert.deepEqual(Object.keys(body).sort(), ['protocolVersion', 'requestId', 'source', 'validation'])
  assert.equal(body.protocolVersion, '1')
  assert.equal(body.requestId, REQUEST_ID)
  assert.deepEqual(body.validation, { decoder: 'cloudflare-images', probeFormat: 'image/webp' })
  assert.deepEqual(
    {
      detectedMimeType: body.source.detectedMimeType,
      width: body.source.width,
      height: body.source.height,
      orientation: body.source.orientation,
      isAnimated: body.source.isAnimated,
    },
    { detectedMimeType: 'image/png', width: 120, height: 60, orientation: 1, isAnimated: false },
  )
  assert.match(body.source.sha256, /^[0-9a-f]{64}$/)
  assert.equal(JSON.stringify(body).includes('display'), false)
  assert.equal(JSON.stringify(body).includes('thumbnail'), false)
  assert.equal(JSON.stringify(body).includes('watermark'), false)
  assert.equal(images.calls.input.length, 1)
  assert.equal(images.calls.input[0].outputs.length, 1)
  assert.deepEqual(images.calls.input[0].transforms, [{ width: 2, height: 2, fit: 'scale-down' }])
  assert.equal(images.calls.input[0].draws.length, 0)
  assert.equal(images.calls.text.length, 0)
  assert.equal(probe.reads, 2)
  assert.equal(probe.completed, true)
})

test('validate-only has an exact field set and does not require photographer_name', async () => {
  const validImages = new MockImagesBinding()
  validImages.queueOutput(webpLossless(2, 1))
  assert.equal((await handleGalleryImageWorkerRequest(makeValidateRequest(), enabledEnv(validImages))).status, 200)

  for (const [request, expectedCode] of [
    [makeValidateRequest({ extra: ['photographer_name', 'Not accepted'] }), 'UNEXPECTED_FIELD'],
    [makeValidateRequest({ extra: ['transform', 'width=1'] }), 'UNEXPECTED_FIELD'],
    [makeValidateRequest({ missing: 'original_filename' }), 'MISSING_FIELD'],
    [makeValidateRequest({ duplicate: ['request_id', 'request_other_123456'] }), 'DUPLICATE_FIELD'],
  ]) {
    const images = new MockImagesBinding()
    const response = await handleGalleryImageWorkerRequest(request, enabledEnv(images))
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, expectedCode)
    assert.equal(images.calls.input.length, 0)
  }
})

test('validate-only rejects MIME spoofing, unsafe dimensions, APNG, and animated WebP before Images', async () => {
  const cases = [
    makeValidateRequest({ image: png(10, 10), declaredMimeType: 'image/jpeg' }),
    makeValidateRequest({ image: png(12_001, 1) }),
    makeValidateRequest({ image: png(7_000, 6_000) }),
    makeValidateRequest({ image: png(10, 10, [pngChunk('acTL', Uint8Array.of(0, 0, 0, 1, 0, 0, 0, 0))]) }),
    makeValidateRequest({ image: animatedWebP(), declaredMimeType: 'image/webp' }),
  ]
  for (const request of cases) {
    const images = new MockImagesBinding()
    const response = await handleGalleryImageWorkerRequest(request, enabledEnv(images))
    assert.equal(response.status, 422)
    assert.deepEqual(await response.json(), safeError('IMAGE_PROCESSING_FAILED', 'The image could not be processed.'))
    assert.equal(images.calls.input.length, 0)
  }
})

test('validate-only rejects an oversized request before reading or transforming it', async () => {
  const images = new MockImagesBinding()
  const request = makeValidateRequest()
  request.headers.set('content-length', String(GALLERY_IMAGE_MAX_REQUEST_BYTES + 1))
  const response = await handleGalleryImageWorkerRequest(request, enabledEnv(images))
  assert.equal(response.status, 413)
  assert.equal((await response.json()).error.code, 'REQUEST_TOO_LARGE')
  assert.equal(images.calls.input.length, 0)
})

test('validate-only rejects an image larger than 10 MiB without invoking Images', async () => {
  const images = new MockImagesBinding()
  const response = await handleGalleryImageWorkerRequest(
    makeValidateRequest({ image: new Uint8Array(GALLERY_IMAGE_MAX_FILE_BYTES + 1) }),
    enabledEnv(images),
  )
  assert.equal(response.status, 413)
  assert.equal((await response.json()).error.code, 'IMAGE_TOO_LARGE')
  assert.equal(images.calls.input.length, 0)
})

test('validate-only fails closed when the probe stream fails after partial output', async () => {
  const images = new MockImagesBinding()
  images.queueStreamFailure(webpLossless(2, 1).subarray(0, 10), new Error('SECRET probe stream failure'))
  const response = await handleGalleryImageWorkerRequest(makeValidateRequest(), enabledEnv(images))
  assert.equal(response.status, 422)
  const text = await response.text()
  assert.equal(text.includes('SECRET'), false)
  assert.deepEqual(JSON.parse(text), safeError('IMAGE_PROCESSING_FAILED', 'The image could not be processed.'))
  assert.equal(images.calls.text.length, 0)
})

test('a valid fixed-protocol request returns only metadata and processed WebP derivatives', async () => {
  const images = successfulImages()
  const privateMarker = 'PRIVATE_ORIGINAL_GPS_MARKER'
  const original = png(1_000, 500, [pngChunk('tEXt', new TextEncoder().encode(privateMarker))])
  const response = await handleGalleryImageWorkerRequest(makeRequest({ image: original }), enabledEnv(images))

  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /^multipart\/form-data;/)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const encodedResponse = new Uint8Array(await response.clone().arrayBuffer())
  assert.equal(new TextDecoder().decode(encodedResponse).includes(privateMarker), false)

  const form = await response.formData()
  assert.deepEqual([...form.keys()].sort(), ['display', 'metadata', 'thumbnail'])
  const metadata = JSON.parse(String(form.get('metadata')))
  assert.equal(metadata.protocolVersion, '1')
  assert.equal(metadata.requestId, REQUEST_ID)
  assert.equal(metadata.source.detectedMimeType, 'image/png')
  assert.deepEqual(
    { width: metadata.source.width, height: metadata.source.height },
    { width: 1_000, height: 500 },
  )
  assert.match(metadata.source.sha256, /^[0-9a-f]{64}$/)
  assert.equal(form.get('display').type, 'image/webp')
  assert.equal(form.get('thumbnail').type, 'image/webp')
  assert.equal(images.calls.input.length, 4)
  assert.equal(images.calls.info.length, 0)
})

test('process parser accepts the unified photographer-name Unicode boundaries unchanged', async () => {
  for (const photographerName of [
    'ASCII Photographer',
    '中文攝影者',
    '日本語フォトグラファー',
    '匿名',
    '📷',
    'A'.repeat(100),
    '📷'.repeat(100),
  ]) {
    const parsed = await parseGalleryImageRequest(makeRequest({ photographerName }))
    assert.equal(parsed.photographerName, photographerName)
  }
})

test('process parser rejects invalid photographer names with one protocol error', async () => {
  for (const photographerName of [
    '',
    '   ',
    ' padded ',
    'bad\u0000name',
    'A'.repeat(101),
    '📷'.repeat(101),
    new Blob(['not text']),
  ]) {
    await assert.rejects(
      parseGalleryImageRequest(makeRequest({ photographerName })),
      (error) => error instanceof GalleryImageRequestError
        && error.status === 400
        && error.code === 'INVALID_PHOTOGRAPHER',
    )
  }
})

test('the image processor accepts exact Preview and Production modes and rejects unsafe configuration', async () => {
  for (const environment of ['preview', 'production']) {
    const images = new MockImagesBinding()
    images.queueOutput(webpLossless(2, 1))
    const response = await handleGalleryImageWorkerRequest(makeValidateRequest(), {
      ...enabledEnv(images),
      GALLERY_IMAGE_ENVIRONMENT: environment,
    })
    assert.equal(response.status, 200)
  }
  for (const env of [
    { IMAGES: new MockImagesBinding() },
    { ...enabledEnv(new MockImagesBinding()), GALLERY_IMAGE_PROCESSING_ENABLED: 'false' },
    { ...enabledEnv(new MockImagesBinding()), GALLERY_IMAGE_ENVIRONMENT: 'staging' },
    { ...enabledEnv(new MockImagesBinding()), GALLERY_WATERMARK_FONT_URL: '' },
    { ...enabledEnv(new MockImagesBinding()), GALLERY_WATERMARK_FONT_URL: 'http://assets.example.test/font.ttf' },
    { ...enabledEnv(new MockImagesBinding()), GALLERY_WATERMARK_FONT_URL: `${FONT_URL}?override=1` },
  ]) {
    const response = await handleGalleryImageWorkerRequest(makeRequest(), env)
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), safeError('PROCESSING_DISABLED', 'Image processing is not enabled.'))
    assert.equal(env.IMAGES.calls.input.length, 0)
  }
})

test('processing=false rejects validate and process before parsing either request body', async () => {
  for (const endpoint of [ENDPOINT, VALIDATE_ENDPOINT]) {
    const images = new MockImagesBinding()
    const request = new Request(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=deliberately-invalid' },
      body: new TextEncoder().encode('this body would fail multipart parsing'),
    })
    const response = await handleGalleryImageWorkerRequest(request, {
      ...enabledEnv(images),
      GALLERY_IMAGE_PROCESSING_ENABLED: 'false',
    })
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), safeError('PROCESSING_DISABLED', 'Image processing is not enabled.'))
    assert.equal(images.calls.input.length, 0)
  }
})

test('unknown paths are always 404 and do not reveal the internal endpoint', async () => {
  const response = await handleGalleryImageWorkerRequest(
    new Request('https://worker.invalid/anything'),
    enabledEnv(new MockImagesBinding()),
  )
  assert.equal(response.status, 404)
  assert.deepEqual(await response.json(), safeError('NOT_FOUND', 'Not found.'))
})

test('non-POST methods are rejected before processing', async () => {
  for (const endpoint of [ENDPOINT, VALIDATE_ENDPOINT]) {
    const images = new MockImagesBinding()
    const response = await handleGalleryImageWorkerRequest(
      new Request(endpoint, { method: 'GET' }),
      enabledEnv(images),
    )
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), 'POST')
    assert.equal(images.calls.input.length, 0)
  }
})

test('oversized declared requests are rejected before reading or processing', async () => {
  const images = new MockImagesBinding()
  const request = makeRequest()
  request.headers.set('content-length', String(GALLERY_IMAGE_MAX_REQUEST_BYTES + 1))
  const response = await handleGalleryImageWorkerRequest(request, enabledEnv(images))
  assert.equal(response.status, 413)
  assert.equal((await response.json()).error.code, 'REQUEST_TOO_LARGE')
  assert.equal(images.calls.input.length, 0)
})

test('malformed multipart bodies fail with a safe validation error', async () => {
  const images = new MockImagesBinding()
  const request = new Request(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=broken' },
    body: new TextEncoder().encode('not multipart'),
  })
  const response = await handleGalleryImageWorkerRequest(request, enabledEnv(images))
  assert.equal(response.status, 400)
  assert.equal((await response.json()).error.code, 'INVALID_MULTIPART')
  assert.equal(images.calls.input.length, 0)
})

test('unexpected fields cannot supply transforms, URLs, or other client options', async () => {
  const images = new MockImagesBinding()
  const response = await handleGalleryImageWorkerRequest(
    makeRequest({ extra: ['font_url', 'https://attacker.invalid/font.woff2'] }),
    enabledEnv(images),
  )
  assert.equal(response.status, 400)
  assert.equal((await response.json()).error.code, 'UNEXPECTED_FIELD')
  assert.equal(images.calls.input.length, 0)
})

test('declared MIME and actual bytes must agree', async () => {
  const images = new MockImagesBinding()
  const response = await handleGalleryImageWorkerRequest(
    makeRequest({ image: png(10, 10), declaredMimeType: 'image/jpeg' }),
    enabledEnv(images),
  )
  assert.equal(response.status, 422)
  assert.deepEqual(await response.json(), safeError('IMAGE_PROCESSING_FAILED', 'The image could not be processed.'))
  assert.equal(images.calls.input.length, 0)
})

test('Images transformation failures are sanitized and never include internal exceptions', async () => {
  const images = new MockImagesBinding()
  images.queueFailure(new Error('SECRET injected binding failure'))
  const response = await handleGalleryImageWorkerRequest(makeRequest(), enabledEnv(images))
  assert.equal(response.status, 422)
  const text = await response.text()
  assert.equal(text.includes('SECRET'), false)
  assert.deepEqual(JSON.parse(text), safeError('IMAGE_PROCESSING_FAILED', 'The image could not be processed.'))
})

test('a partial derivative failure does not return the original or a partial success', async () => {
  const images = new MockImagesBinding()
  images.queueOutput(webpLossless(2, 1))
  images.queueOutput(webpLossless(80, 40))
  images.queueOutput(webpLossless(80, 40))
  images.queueFailure(new Error('thumbnail failed'))
  const original = png(80, 40, [pngChunk('tEXt', new TextEncoder().encode('DO_NOT_RETURN_ORIGINAL'))])
  const response = await handleGalleryImageWorkerRequest(makeRequest({ image: original }), enabledEnv(images))
  assert.equal(response.status, 422)
  const text = await response.text()
  assert.equal(text.includes('DO_NOT_RETURN_ORIGINAL'), false)
  assert.deepEqual(JSON.parse(text), safeError('IMAGE_PROCESSING_FAILED', 'The image could not be processed.'))
})

function safeError(code, message) {
  return { ok: false, error: { code, message } }
}

function enabledEnv(images) {
  return {
    IMAGES: images,
    GALLERY_IMAGE_PROCESSING_ENABLED: 'true',
    GALLERY_IMAGE_ENVIRONMENT: 'preview',
    GALLERY_WATERMARK_FONT_URL: FONT_URL,
  }
}

function makeRequest(options = {}) {
  const image = options.image ?? png(100, 50)
  const declaredMimeType = options.declaredMimeType ?? 'image/png'
  const form = new FormData()
  form.set('protocol_version', '1')
  form.set('request_id', REQUEST_ID)
  form.set('declared_mime_type', declaredMimeType)
  form.set('original_filename', 'untrusted-upload.bin')
  form.set('photographer_name', options.photographerName ?? 'Gallery Photographer')
  form.set('image', new Blob([image], { type: declaredMimeType }), 'upload.bin')
  if (options.extra) form.set(options.extra[0], options.extra[1])
  return new Request(ENDPOINT, { method: 'POST', body: form })
}

function makeValidateRequest(options = {}) {
  const image = options.image ?? png(100, 50)
  const declaredMimeType = options.declaredMimeType ?? 'image/png'
  const form = new FormData()
  form.set('protocol_version', '1')
  form.set('request_id', REQUEST_ID)
  form.set('declared_mime_type', declaredMimeType)
  form.set('original_filename', 'untrusted-upload.bin')
  form.set('image', new Blob([image], { type: declaredMimeType }), 'upload.bin')
  if (options.missing) form.delete(options.missing)
  if (options.duplicate) form.append(options.duplicate[0], options.duplicate[1])
  if (options.extra) form.set(options.extra[0], options.extra[1])
  return new Request(VALIDATE_ENDPOINT, { method: 'POST', body: form })
}

function successfulImages() {
  const images = new MockImagesBinding()
  images.queueOutput(webpLossless(2, 1))
  images.queueOutput(webpLossless(1_000, 500))
  images.queueOutput(webpLossless(1_000, 500))
  images.queueOutput(webpLossless(480, 240))
  return images
}

class MockImagesBinding {
  calls = { info: [], input: [], text: [] }
  outcomes = []

  async info(stream) {
    this.calls.info.push(stream)
    throw new Error('Mock info() must not be used.')
  }

  input(stream) {
    const call = { kind: 'input', stream, transforms: [], draws: [], outputs: [] }
    this.calls.input.push(call)
    return new MockImageTransformer(this, call)
  }

  text(content, options) {
    const call = { kind: 'text', content, options, transforms: [], draws: [], outputs: [] }
    this.calls.text.push(call)
    return new MockImageTransformer(this, call)
  }

  queueOutput(bytes) {
    this.outcomes.push({ type: 'output', bytes })
  }

  queueChunkedOutput(chunks) {
    const outcome = { type: 'chunked', chunks, reads: 0, completed: false }
    this.outcomes.push(outcome)
    return outcome
  }

  queueStreamFailure(bytes, error) {
    this.outcomes.push({ type: 'stream-failure', bytes, error })
  }

  queueFailure(error) {
    this.outcomes.push({ type: 'failure', error })
  }

  takeOutcome() {
    const outcome = this.outcomes.shift()
    if (!outcome) throw new Error('Mock Images output was not configured.')
    return outcome
  }
}

class MockImageTransformer {
  constructor(binding, call) {
    this.binding = binding
    this.call = call
  }

  transform(options) {
    this.call.transforms.push(structuredClone(options))
    return this
  }

  draw(image, options) {
    this.call.draws.push({ image, options: structuredClone(options) })
    return this
  }

  async output(options) {
    this.call.outputs.push(structuredClone(options))
    if (this.call.kind === 'input') await consume(this.call.stream)
    const outcome = this.binding.takeOutcome()
    if (outcome.type === 'failure') throw outcome.error
    let image
    if (outcome.type === 'chunked') {
      let index = 0
      image = () => new ReadableStream({
        pull(controller) {
          if (index < outcome.chunks.length) {
            controller.enqueue(outcome.chunks[index])
            outcome.reads += 1
            index += 1
            return
          }
          outcome.completed = true
          controller.close()
        },
      })
    } else if (outcome.type === 'stream-failure') {
      let emitted = false
      image = () => new ReadableStream({
        pull(controller) {
          if (!emitted) {
            emitted = true
            controller.enqueue(outcome.bytes)
            return
          }
          controller.error(outcome.error)
        },
      })
    } else {
      image = () => new ReadableStream({
        start(controller) {
          controller.enqueue(outcome.bytes)
          controller.close()
        },
      })
    }
    return {
      contentType: () => 'image/webp',
      image,
      response: () => new Response(outcome.bytes ?? new Uint8Array(), { headers: { 'content-type': 'image/webp' } }),
    }
  }
}

async function consume(stream) {
  const reader = stream.getReader()
  while (!(await reader.read()).done) { /* consume source */ }
}

function png(width, height, extraChunks = []) {
  const header = new Uint8Array(13)
  writeU32BE(header, 0, width)
  writeU32BE(header, 4, height)
  header.set([8, 6, 0, 0, 0], 8)
  return concat(
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]),
    pngChunk('IHDR', header), ...extraChunks,
    pngChunk('IDAT', Uint8Array.of(0x78, 1)), pngChunk('IEND', new Uint8Array()),
  )
}

function pngChunk(type, data) {
  const content = concat(new TextEncoder().encode(type), data)
  const result = new Uint8Array(4 + content.length + 4)
  writeU32BE(result, 0, data.length)
  result.set(content, 4)
  writeU32BE(result, result.length - 4, crc32(content))
  return result
}

function webpLossless(width, height) {
  const w = width - 1
  const h = height - 1
  const payload = Uint8Array.of(0x2f, w & 255, ((w >>> 8) & 0x3f) | ((h & 3) << 6), (h >>> 2) & 255, (h >>> 10) & 15)
  const chunk = new Uint8Array(8 + payload.length + (payload.length % 2))
  chunk.set(new TextEncoder().encode('VP8L'))
  writeU32LE(chunk, 4, payload.length)
  chunk.set(payload, 8)
  const body = concat(new TextEncoder().encode('WEBP'), chunk)
  const result = concat(new TextEncoder().encode('RIFF'), new Uint8Array(4), body)
  writeU32LE(result, 4, body.length)
  return result
}

function animatedWebP() {
  const extended = Uint8Array.of(2, 0, 0, 0, 9, 0, 0, 9, 0, 0)
  const extendedChunk = new Uint8Array(8 + extended.length)
  extendedChunk.set(new TextEncoder().encode('VP8X'))
  writeU32LE(extendedChunk, 4, extended.length)
  extendedChunk.set(extended, 8)
  const body = concat(new TextEncoder().encode('WEBP'), extendedChunk)
  const result = concat(new TextEncoder().encode('RIFF'), new Uint8Array(4), body)
  writeU32LE(result, 4, body.length)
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

function writeU32BE(bytes, offset, value) {
  bytes.set([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255], offset)
}

function writeU32LE(bytes, offset, value) {
  bytes.set([value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255], offset)
}

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}
