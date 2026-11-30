import {
  GALLERY_IMAGE_MAX_FILE_BYTES,
  GALLERY_IMAGE_PROCESS_PATH,
  GALLERY_IMAGE_PROTOCOL_VERSION,
  GALLERY_IMAGE_VALIDATE_PATH,
  isValidGalleryPhotographerName,
  type GalleryImageAllowedMimeType,
  type GalleryImageWorkerSuccessMetadata,
} from '../../../gallery-image-worker/src/protocol.ts'
import type {
  GalleryImageDerivativeProcessor,
  GalleryImageInput,
  GalleryImageProcessingResult,
  GalleryProcessedImage,
  GalleryImageValidator,
  GalleryValidatedImage,
} from '../../../src/gallery/imageProcessor.ts'
import { formatGalleryWatermark } from '../../../src/gallery/policy.ts'
import { GalleryImageHeaderInspectionError, inspectGalleryImageHeaders } from './galleryImageHeaderInspector.ts'

const MEBIBYTE = 1024 * 1024
const INTERNAL_WORKER_ORIGIN = 'https://gallery-image.internal'
const RESPONSE_FIELDS = new Set(['metadata', 'display', 'thumbnail'])
const ALLOWED_SOURCE_MIME_TYPES = new Set<GalleryImageAllowedMimeType>(['image/jpeg', 'image/png', 'image/webp'])

export const GALLERY_IMAGE_WORKER_MAX_RESPONSE_BYTES = 25 * MEBIBYTE
export const GALLERY_IMAGE_WORKER_MAX_DISPLAY_BYTES = 20 * MEBIBYTE
export const GALLERY_IMAGE_WORKER_MAX_THUMBNAIL_BYTES = 4 * MEBIBYTE
export const GALLERY_IMAGE_WORKER_MAX_METADATA_BYTES = 16 * 1024
export const GALLERY_IMAGE_WORKER_MAX_VALIDATION_RESPONSE_BYTES = 16 * 1024

export interface GalleryImageWorkerFetcher {
  fetch(request: Request): Promise<Response>
}

export interface GalleryImageWorkerProcessRequest {
  requestId: string
  input: GalleryImageInput
  photographerName: string
}

export interface GalleryImageWorkerValidateRequest {
  requestId: string
  input: GalleryImageInput
}

export class GalleryImageWorkerClientError extends Error {
  readonly code: string
  workerStatus?: number
  derivative?: 'display' | 'thumbnail'
  metadata?: 'EXIF' | 'XMP' | 'ICC' | 'VP8X_FLAGS'
  validationCheck?: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'GalleryImageWorkerClientError'
    this.code = code
  }
}

export class GalleryImageWorkerClient implements GalleryImageValidator, GalleryImageDerivativeProcessor {
  private readonly fetcher: GalleryImageWorkerFetcher

  constructor(fetcher: GalleryImageWorkerFetcher) {
    if (!fetcher || typeof fetcher.fetch !== 'function') throw new TypeError('A Gallery Image Worker fetcher is required.')
    this.fetcher = fetcher
  }

  async validate(request: Readonly<GalleryImageWorkerValidateRequest>): Promise<GalleryValidatedImage> {
    validateBaseRequest(request)
    let sourceInspection: Awaited<ReturnType<typeof inspectGalleryImageHeaders>>
    try {
      sourceInspection = await inspectGalleryImageHeaders(request.input.bytes)
    } catch {
      fail('INVALID_SOURCE', 'The source image failed local safety inspection.')
    }
    if (sourceInspection.detectedMimeType !== request.input.declaredMimeType) {
      fail('INVALID_SOURCE', 'The source image does not match its declared media type.')
    }

    const form = new FormData()
    form.set('protocol_version', GALLERY_IMAGE_PROTOCOL_VERSION)
    form.set('request_id', request.requestId)
    form.set('declared_mime_type', request.input.declaredMimeType)
    form.set('original_filename', request.input.originalFilename)
    form.set('image', new Blob([request.input.bytes], { type: request.input.declaredMimeType }), request.input.originalFilename)

    let response: Response
    try {
      response = await this.fetcher.fetch(new Request(
        `${INTERNAL_WORKER_ORIGIN}${GALLERY_IMAGE_VALIDATE_PATH}`,
        { method: 'POST', body: form },
      ))
    } catch {
      fail('WORKER_UNAVAILABLE', 'The image validation service is unavailable.')
    }
    if (response.status === 503) fail('PROCESSING_DISABLED', 'Image processing is disabled.')
    if (response.status !== 200) fail('WORKER_REJECTED', 'The image validation service rejected the request.')

    try {
      return await parseValidationResponse(response, request, sourceInspection)
    } catch (error) {
      if (error instanceof GalleryImageWorkerClientError) throw error
      fail('INVALID_WORKER_RESPONSE', 'The image validation service returned an invalid response.')
    }
  }

  async process(request: Readonly<GalleryImageWorkerProcessRequest>): Promise<GalleryImageProcessingResult> {
    validateProcessRequest(request)
    const sourceInspection = await inspectGalleryImageHeaders(request.input.bytes)
    if (sourceInspection.detectedMimeType !== request.input.declaredMimeType) {
      fail('INVALID_SOURCE', 'The source image does not match its declared media type.')
    }

    const form = new FormData()
    form.set('protocol_version', GALLERY_IMAGE_PROTOCOL_VERSION)
    form.set('request_id', request.requestId)
    form.set('declared_mime_type', request.input.declaredMimeType)
    form.set('original_filename', request.input.originalFilename)
    form.set('photographer_name', request.photographerName)
    form.set('image', new Blob([request.input.bytes], { type: request.input.declaredMimeType }), request.input.originalFilename)

    let response: Response
    try {
      response = await this.fetcher.fetch(new Request(
        `${INTERNAL_WORKER_ORIGIN}${GALLERY_IMAGE_PROCESS_PATH}`,
        { method: 'POST', body: form },
      ))
    } catch {
      fail('WORKER_UNAVAILABLE', 'The image processing service is unavailable.')
    }

    try {
      if (response.status === 503) fail('PROCESSING_DISABLED', 'Image processing is disabled.')
      if (!response.ok) fail('WORKER_REJECTED', 'The image processing service rejected the request.')
      return await parseSuccessResponse(response, request, sourceInspection)
    } catch (error) {
      const failure = error instanceof GalleryImageWorkerClientError ? error
        : new GalleryImageWorkerClientError('INVALID_WORKER_RESPONSE', 'The image processing service returned an invalid response.')
      failure.workerStatus = response.status
      throw failure
    }
  }
}

function validateBaseRequest(request: Readonly<GalleryImageWorkerValidateRequest>): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/.test(request.requestId)) {
    fail('INVALID_REQUEST', 'The image processing request ID is invalid.')
  }
  if (!ALLOWED_SOURCE_MIME_TYPES.has(request.input.declaredMimeType as GalleryImageAllowedMimeType)) {
    fail('INVALID_REQUEST', 'The declared image media type is not supported.')
  }
  if (!request.input.originalFilename || request.input.originalFilename.length > 255
    || /[/\\\0\r\n]/.test(request.input.originalFilename)) {
    fail('INVALID_REQUEST', 'The original filename is invalid.')
  }
  if (!(request.input.bytes instanceof ArrayBuffer)
    || request.input.bytes.byteLength === 0
    || request.input.bytes.byteLength > GALLERY_IMAGE_MAX_FILE_BYTES) {
    fail('INVALID_REQUEST', 'The source image size is invalid.')
  }
}

function validateProcessRequest(request: Readonly<GalleryImageWorkerProcessRequest>): void {
  validateBaseRequest(request)
  if (!isValidGalleryPhotographerName(request.photographerName)) {
    fail('INVALID_REQUEST', 'The photographer name is invalid.')
  }
}

async function parseValidationResponse(
  response: Response,
  request: Readonly<GalleryImageWorkerValidateRequest>,
  sourceInspection: Awaited<ReturnType<typeof inspectGalleryImageHeaders>>,
): Promise<GalleryValidatedImage> {
  const contentType = response.headers.get('content-type') ?? ''
  if (!/^application\/json\s*(?:;|$)/i.test(contentType)) {
    fail('INVALID_WORKER_RESPONSE', 'The image validation response is not JSON.')
  }
  const declaredLength = parseDeclaredLength(response.headers.get('content-length'))
  if (declaredLength !== null && declaredLength > GALLERY_IMAGE_WORKER_MAX_VALIDATION_RESPONSE_BYTES) {
    fail('RESPONSE_TOO_LARGE', 'The image validation response exceeds the size limit.')
  }
  const encoded = await readResponseWithLimit(response.body, GALLERY_IMAGE_WORKER_MAX_VALIDATION_RESPONSE_BYTES)
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(encoded)
  } catch {
    fail('INVALID_WORKER_RESPONSE', 'The image validation response is not valid UTF-8.')
  }
  const value = parseStrictJson(text)
  assertRecordKeys(value, ['protocolVersion', 'requestId', 'source', 'validation'])
  const metadata = value as Record<string, unknown>
  if (metadata.protocolVersion !== GALLERY_IMAGE_PROTOCOL_VERSION || metadata.requestId !== request.requestId) {
    fail('PROTOCOL_MISMATCH', 'The image validation response does not match the request.')
  }
  assertRecordKeys(metadata.validation, ['decoder', 'probeFormat'])
  const validation = metadata.validation as Record<string, unknown>
  if (validation.decoder !== 'cloudflare-images' || validation.probeFormat !== 'image/webp') {
    fail('INVALID_WORKER_RESPONSE', 'The image validation method is invalid.')
  }
  const source = parseValidationSource(metadata.source)
  if (source.detectedMimeType !== sourceInspection.detectedMimeType
    || source.width !== sourceInspection.width
    || source.height !== sourceInspection.height
    || source.orientation !== sourceInspection.orientation
    || source.sha256 !== sourceInspection.sha256) {
    fail('SOURCE_MISMATCH', 'The image validation source metadata is invalid.')
  }
  return source
}

function parseValidationSource(value: unknown): GalleryValidatedImage {
  assertRecordKeys(value, ['detectedMimeType', 'width', 'height', 'orientation', 'isAnimated', 'sha256'])
  const source = value as Record<string, unknown>
  if (!ALLOWED_SOURCE_MIME_TYPES.has(source.detectedMimeType as GalleryImageAllowedMimeType)
    || !positiveInteger(source.width, 12_000)
    || !positiveInteger(source.height, 12_000)
    || (source.width as number) * (source.height as number) > 40_000_000
    || !positiveInteger(source.orientation, 8)
    || source.isAnimated !== false
    || typeof source.sha256 !== 'string'
    || !/^[0-9a-f]{64}$/.test(source.sha256)) {
    fail('INVALID_WORKER_RESPONSE', 'The image validation source metadata is malformed.')
  }
  return source as unknown as GalleryValidatedImage
}

async function parseSuccessResponse(
  response: Response,
  request: Readonly<GalleryImageWorkerProcessRequest>,
  sourceInspection: Awaited<ReturnType<typeof inspectGalleryImageHeaders>>,
): Promise<GalleryImageProcessingResult> {
  const contentType = response.headers.get('content-type') ?? ''
  if (!/^multipart\/form-data\s*;/i.test(contentType) || !/\bboundary=/i.test(contentType)) {
    fail('INVALID_WORKER_RESPONSE', 'The image processing response is not multipart data.')
  }
  const declaredLength = parseDeclaredLength(response.headers.get('content-length'))
  if (declaredLength !== null && declaredLength > GALLERY_IMAGE_WORKER_MAX_RESPONSE_BYTES) {
    fail('RESPONSE_TOO_LARGE', 'The image processing response exceeds the size limit.')
  }
  const encoded = await readResponseWithLimit(response.body, GALLERY_IMAGE_WORKER_MAX_RESPONSE_BYTES)

  let form: FormData
  try {
    form = await new Response(encoded, { headers: { 'content-type': contentType } }).formData()
  } catch {
    fail('INVALID_WORKER_RESPONSE', 'The image processing multipart response is malformed.')
  }
  assertExactFields(form)

  const metadataText = form.get('metadata')
  if (typeof metadataText !== 'string' || new TextEncoder().encode(metadataText).byteLength > GALLERY_IMAGE_WORKER_MAX_METADATA_BYTES) {
    fail('INVALID_WORKER_RESPONSE', 'The image processing metadata is invalid.')
  }
  const metadata = parseMetadata(metadataText, request, sourceInspection)
  const display = await parseDerivativePart(form, 'display', metadata.display, GALLERY_IMAGE_WORKER_MAX_DISPLAY_BYTES, 1_920)
  const thumbnail = await parseDerivativePart(form, 'thumbnail', metadata.thumbnail, GALLERY_IMAGE_WORKER_MAX_THUMBNAIL_BYTES, 480)

  return {
    source: {
      ...metadata.source,
      isAnimated: false,
    },
    metadataStripped: true,
    watermarkText: metadata.watermarkText,
    display,
    thumbnail,
  }
}

function assertExactFields(form: FormData): void {
  const seen = new Set<string>()
  for (const [name] of form.entries()) {
    if (!RESPONSE_FIELDS.has(name) || seen.has(name)) {
      fail('INVALID_WORKER_RESPONSE', 'The image processing response fields are invalid.')
    }
    seen.add(name)
  }
  for (const name of RESPONSE_FIELDS) {
    if (!seen.has(name)) fail('INVALID_WORKER_RESPONSE', 'The image processing response is incomplete.')
  }
}

function parseMetadata(
  text: string,
  request: Readonly<GalleryImageWorkerProcessRequest>,
  sourceInspection: Awaited<ReturnType<typeof inspectGalleryImageHeaders>>,
): GalleryImageWorkerSuccessMetadata {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    fail('INVALID_WORKER_RESPONSE', 'The image processing metadata is malformed.')
  }
  assertRecordKeys(value, ['protocolVersion', 'requestId', 'source', 'watermarkText', 'display', 'thumbnail'])
  const metadata = value as Record<string, unknown>
  if (metadata.protocolVersion !== GALLERY_IMAGE_PROTOCOL_VERSION || metadata.requestId !== request.requestId) {
    fail('PROTOCOL_MISMATCH', 'The image processing response does not match the request.')
  }
  if (metadata.watermarkText !== formatGalleryWatermark(request.photographerName)) {
    fail('WATERMARK_MISMATCH', 'The image processing watermark is invalid.')
  }
  const source = parseSourceMetadata(metadata.source)
  if (source.detectedMimeType !== sourceInspection.detectedMimeType
    || source.width !== sourceInspection.width
    || source.height !== sourceInspection.height
    || source.orientation !== sourceInspection.orientation
    || source.sha256 !== sourceInspection.sha256) {
    fail('SOURCE_MISMATCH', 'The image processing source metadata is invalid.')
  }
  return {
    protocolVersion: GALLERY_IMAGE_PROTOCOL_VERSION,
    requestId: request.requestId,
    source,
    watermarkText: metadata.watermarkText,
    display: parseDerivativeMetadata(metadata.display),
    thumbnail: parseDerivativeMetadata(metadata.thumbnail),
  }
}

function parseSourceMetadata(value: unknown): GalleryImageWorkerSuccessMetadata['source'] {
  assertRecordKeys(value, ['detectedMimeType', 'width', 'height', 'orientation', 'sha256'])
  const source = value as Record<string, unknown>
  if (!ALLOWED_SOURCE_MIME_TYPES.has(source.detectedMimeType as GalleryImageAllowedMimeType)
    || !positiveInteger(source.width, 12_000)
    || !positiveInteger(source.height, 12_000)
    || !positiveInteger(source.orientation, 8)
    || typeof source.sha256 !== 'string'
    || !/^[0-9a-f]{64}$/.test(source.sha256)) {
    fail('INVALID_WORKER_RESPONSE', 'The image processing source metadata is malformed.')
  }
  return source as unknown as GalleryImageWorkerSuccessMetadata['source']
}

function parseDerivativeMetadata(value: unknown): GalleryImageWorkerSuccessMetadata['display'] {
  assertRecordKeys(value, ['mimeType', 'width', 'height'])
  const derivative = value as Record<string, unknown>
  if (derivative.mimeType !== 'image/webp'
    || !positiveInteger(derivative.width, 12_000)
    || !positiveInteger(derivative.height, 12_000)) {
    fail('INVALID_WORKER_RESPONSE', 'The image derivative metadata is malformed.')
  }
  return derivative as unknown as GalleryImageWorkerSuccessMetadata['display']
}

async function parseDerivativePart(
  form: FormData,
  part: 'display' | 'thumbnail',
  metadata: GalleryImageWorkerSuccessMetadata['display'],
  maximumBytes: number,
  maximumLongestEdge: number,
): Promise<GalleryProcessedImage> {
  try {
    return await parseDerivative(form.get(part), `${part}.webp`, metadata, maximumBytes, maximumLongestEdge)
  } catch (error) {
    const failure = error instanceof GalleryImageWorkerClientError ? error
      : new GalleryImageWorkerClientError('INVALID_WORKER_RESPONSE', 'The image processing service returned an invalid response.')
    if (error instanceof GalleryImageHeaderInspectionError) failure.validationCheck = error.code
    failure.derivative = part
    throw failure
  }
}

async function parseDerivative(
  value: FormDataEntryValue | null,
  expectedFilename: string,
  metadata: GalleryImageWorkerSuccessMetadata['display'],
  maximumBytes: number,
  maximumLongestEdge: number,
): Promise<GalleryProcessedImage> {
  if (!(value instanceof File)
    || value.name !== expectedFilename
    || value.type !== 'image/webp'
    || value.size === 0
    || value.size > maximumBytes) {
    fail('INVALID_DERIVATIVE', 'The image processing derivative is invalid.')
  }
  const bytes = await value.arrayBuffer()
  const inspection = await inspectGalleryImageHeaders(bytes, {
    maxFileBytes: maximumBytes,
    maxWidth: maximumLongestEdge,
    maxHeight: maximumLongestEdge,
    maxPixels: maximumLongestEdge * maximumLongestEdge,
    maxContainerEntries: 4_096,
  })
  if (inspection.detectedMimeType !== 'image/webp'
    || inspection.isAnimated !== false
    || inspection.width !== metadata.width
    || inspection.height !== metadata.height
    || Math.max(inspection.width, inspection.height) > maximumLongestEdge) {
    fail('DERIVATIVE_MISMATCH', 'The image processing derivative does not match its metadata.')
  }
  assertWebPHasNoMetadata(bytes)
  return { bytes, mimeType: 'image/webp', width: inspection.width, height: inspection.height }
}

function assertWebPHasNoMetadata(input: ArrayBuffer): void {
  const bytes = new Uint8Array(input)
  let offset = 12
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) fail('INVALID_DERIVATIVE', 'The WebP derivative is malformed.')
    const type = String.fromCharCode(...bytes.subarray(offset, offset + 4))
    const length = readU32LE(bytes, offset + 4)
    const dataStart = offset + 8
    if (length > bytes.length - dataStart) fail('INVALID_DERIVATIVE', 'The WebP derivative is malformed.')
    const dataEnd = dataStart + length
    const paddedEnd = dataEnd + (length % 2)
    if (paddedEnd > bytes.length) fail('INVALID_DERIVATIVE', 'The WebP derivative is malformed.')
    if (type === 'EXIF' || type === 'XMP ' || type === 'ICCP') {
      const failure = new GalleryImageWorkerClientError('DERIVATIVE_METADATA_PRESENT', 'The WebP derivative contains private metadata.')
      failure.metadata = type === 'EXIF' ? 'EXIF' : type === 'XMP ' ? 'XMP' : 'ICC'
      throw failure
    }
    if (type === 'VP8X' && length >= 1 && ((bytes[dataStart] as number) & 0x2c) !== 0) {
      const failure = new GalleryImageWorkerClientError('DERIVATIVE_METADATA_PRESENT', 'The WebP derivative advertises private metadata.')
      failure.metadata = 'VP8X_FLAGS'
      throw failure
    }
    offset = paddedEnd
  }
}

async function readResponseWithLimit(body: ReadableStream<Uint8Array> | null, maximumBytes: number): Promise<ArrayBuffer> {
  if (!body) fail('INVALID_WORKER_RESPONSE', 'The image processing response body is missing.')
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const item = await reader.read()
      if (item.done) break
      total += item.value.byteLength
      if (!Number.isSafeInteger(total) || total > maximumBytes) {
        await reader.cancel()
        fail('RESPONSE_TOO_LARGE', 'The image processing response exceeds the size limit.')
      }
      chunks.push(item.value)
    }
  } catch (error) {
    if (error instanceof GalleryImageWorkerClientError) throw error
    fail('INVALID_WORKER_RESPONSE', 'The image processing response could not be read.')
  }
  if (total === 0) fail('INVALID_WORKER_RESPONSE', 'The image processing response is empty.')
  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output.buffer
}

function parseDeclaredLength(value: string | null): number | null {
  if (value === null) return null
  if (!/^\d+$/.test(value)) fail('INVALID_WORKER_RESPONSE', 'The image processing content length is invalid.')
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) fail('INVALID_WORKER_RESPONSE', 'The image processing content length is invalid.')
  return parsed
}

function assertRecordKeys(value: unknown, expectedKeys: readonly string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    fail('INVALID_WORKER_RESPONSE', 'The image processing metadata schema is invalid.')
  }
  const keys = Object.keys(value as Record<string, unknown>).sort()
  const expected = [...expectedKeys].sort()
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    fail('INVALID_WORKER_RESPONSE', 'The image processing metadata schema is invalid.')
  }
}

function positiveInteger(value: unknown, maximum: number): value is number {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) <= maximum
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] as number)
    + ((bytes[offset + 1] as number) << 8)
    + ((bytes[offset + 2] as number) << 16)
    + ((bytes[offset + 3] as number) * 0x1000000)) >>> 0
}

// JSON.parse silently accepts duplicate object keys. Validation responses use this
// bounded recursive-descent parser so duplicate keys fail closed before schema checks.
function parseStrictJson(text: string): unknown {
  let offset = 0
  let nodes = 0

  const whitespace = (): void => {
    while (offset < text.length
      && (text[offset] === ' ' || text[offset] === '\t' || text[offset] === '\r' || text[offset] === '\n')) {
      offset += 1
    }
  }
  const value = (depth: number): unknown => {
    if (depth > 16 || ++nodes > 128) throw new Error('JSON structure limit exceeded.')
    whitespace()
    const token = text[offset]
    if (token === '{') return object(depth + 1)
    if (token === '[') return array(depth + 1)
    if (token === '"') return string()
    for (const [literal, result] of [['true', true], ['false', false], ['null', null]] as const) {
      if (text.startsWith(literal, offset)) {
        offset += literal.length
        return result
      }
    }
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(offset))
    if (!match) throw new Error('Invalid JSON value.')
    offset += match[0].length
    const result = Number(match[0])
    if (!Number.isFinite(result)) throw new Error('Invalid JSON number.')
    return result
  }
  const string = (): string => {
    const start = offset
    offset += 1
    while (offset < text.length) {
      const code = text.charCodeAt(offset)
      if (code === 0x22) {
        offset += 1
        return JSON.parse(text.slice(start, offset)) as string
      }
      if (code < 0x20) throw new Error('Invalid JSON string.')
      if (code === 0x5c) {
        offset += 1
        if (offset >= text.length || !/["\\/bfnrtu]/.test(text[offset] as string)) {
          throw new Error('Invalid JSON escape.')
        }
        if (text[offset] === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(offset + 1, offset + 5))) throw new Error('Invalid Unicode escape.')
          offset += 4
        }
      }
      offset += 1
    }
    throw new Error('Unterminated JSON string.')
  }
  const object = (depth: number): Record<string, unknown> => {
    offset += 1
    whitespace()
    const result: Record<string, unknown> = {}
    const keys = new Set<string>()
    if (text[offset] === '}') { offset += 1; return result }
    while (true) {
      whitespace()
      if (text[offset] !== '"') throw new Error('Invalid JSON object key.')
      const key = string()
      if (keys.has(key)) throw new Error('Duplicate JSON object key.')
      keys.add(key)
      whitespace()
      if (text[offset] !== ':') throw new Error('Invalid JSON object.')
      offset += 1
      Object.defineProperty(result, key, { value: value(depth), enumerable: true, configurable: true, writable: true })
      whitespace()
      if (text[offset] === '}') { offset += 1; return result }
      if (text[offset] !== ',') throw new Error('Invalid JSON object.')
      offset += 1
    }
  }
  const array = (depth: number): unknown[] => {
    offset += 1
    whitespace()
    const result: unknown[] = []
    if (text[offset] === ']') { offset += 1; return result }
    while (true) {
      result.push(value(depth))
      whitespace()
      if (text[offset] === ']') { offset += 1; return result }
      if (text[offset] !== ',') throw new Error('Invalid JSON array.')
      offset += 1
    }
  }

  const result = value(0)
  whitespace()
  if (offset !== text.length) throw new Error('Unexpected trailing JSON data.')
  return result
}

function fail(code: string, message: string): never {
  throw new GalleryImageWorkerClientError(code, message)
}
