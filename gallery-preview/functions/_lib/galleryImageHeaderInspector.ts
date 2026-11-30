export type GalleryInspectedMimeType = 'image/jpeg' | 'image/png' | 'image/webp'

export interface GalleryImageHeaderLimits {
  maxFileBytes: number
  maxWidth: number
  maxHeight: number
  maxPixels: number
  maxContainerEntries: number
}

export interface GalleryImageHeaderInspection {
  inspectionKind: 'header-and-container-preflight'
  fullyDecoded: false
  detectedMimeType: GalleryInspectedMimeType
  width: number
  height: number
  pixels: number
  orientation: number
  isAnimated: false
  sha256: string
}

export const DEFAULT_GALLERY_IMAGE_HEADER_LIMITS: Readonly<GalleryImageHeaderLimits> = {
  maxFileBytes: 10 * 1024 * 1024,
  maxWidth: 12_000,
  maxHeight: 12_000,
  maxPixels: 40_000_000,
  maxContainerEntries: 4_096,
}

export class GalleryImageHeaderInspectionError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'GalleryImageHeaderInspectionError'
    this.code = code
  }
}

interface ParsedHeader {
  detectedMimeType: GalleryInspectedMimeType
  width: number
  height: number
  orientation: number
}

export async function inspectGalleryImageHeaders(
  input: ArrayBuffer | Uint8Array,
  limits: Readonly<GalleryImageHeaderLimits> = DEFAULT_GALLERY_IMAGE_HEADER_LIMITS,
): Promise<GalleryImageHeaderInspection> {
  const bytes = Uint8Array.from(input instanceof Uint8Array ? input : new Uint8Array(input))
  validateLimits(limits)
  if (bytes.byteLength === 0) fail('EMPTY_FILE', 'The image is empty.')
  if (bytes.byteLength > limits.maxFileBytes) fail('FILE_TOO_LARGE', 'The image exceeds the header inspection size limit.')

  let parsed: ParsedHeader
  if (hasPrefix(bytes, [0xff, 0xd8])) parsed = inspectJpeg(bytes, limits)
  else if (hasPrefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) parsed = inspectPng(bytes, limits)
  else if (isWebP(bytes)) parsed = inspectWebP(bytes, limits)
  else fail('UNSUPPORTED_FORMAT', 'The bytes are not a supported JPEG, PNG, or WebP container.')

  const pixels = validateDimensions(parsed.width, parsed.height, limits)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const sha256 = [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('')

  return {
    inspectionKind: 'header-and-container-preflight',
    fullyDecoded: false,
    ...parsed,
    pixels,
    isAnimated: false,
    sha256,
  }
}

function inspectJpeg(bytes: Uint8Array, limits: Readonly<GalleryImageHeaderLimits>): ParsedHeader {
  let offset = 2
  let entries = 0
  let dimensions: { width: number; height: number } | null = null
  let orientation = 1
  let sawScan = false
  let sawEnd = false

  while (offset < bytes.length) {
    if (++entries > limits.maxContainerEntries) fail('TOO_MANY_SEGMENTS', 'The JPEG contains too many segments.')
    if (bytes[offset] !== 0xff) fail('INVALID_JPEG_MARKER', 'Expected a JPEG marker.')
    while (offset < bytes.length && bytes[offset] === 0xff) offset++
    if (offset >= bytes.length) fail('TRUNCATED_JPEG', 'The JPEG ends inside a marker.')
    const marker = bytes[offset++] as number
    if (marker === 0x00) fail('INVALID_JPEG_MARKER', 'A stuffed JPEG byte appeared outside scan data.')
    if (marker === 0xd9) {
      sawEnd = true
      break
    }
    if (marker === 0xd8) fail('INVALID_JPEG_MARKER', 'The JPEG contains a duplicate start marker.')
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue

    const segmentLength = readU16BE(bytes, offset, 'TRUNCATED_JPEG')
    if (segmentLength < 2) fail('INVALID_JPEG_LENGTH', 'A JPEG segment has an invalid length.')
    const dataStart = offset + 2
    const dataEnd = checkedEnd(dataStart, segmentLength - 2, bytes.length, 'TRUNCATED_JPEG')

    if (isStartOfFrame(marker)) {
      if (dimensions) fail('MULTIPLE_IMAGE_HEADERS', 'The JPEG contains multiple frame headers.')
      if (dataEnd - dataStart < 6) fail('TRUNCATED_JPEG', 'The JPEG frame header is truncated.')
      const height = readU16BE(bytes, dataStart + 1, 'TRUNCATED_JPEG')
      const width = readU16BE(bytes, dataStart + 3, 'TRUNCATED_JPEG')
      dimensions = { width, height }
    } else if (marker === 0xe1 && matchesAscii(bytes, dataStart, 'Exif\0\0')) {
      orientation = parseExifOrientation(bytes, dataStart + 6, dataEnd)
    }

    offset = dataEnd
    if (marker === 0xda) {
      sawScan = true
      offset = skipJpegScan(bytes, offset)
    }
  }

  if (!sawEnd) fail('MISSING_JPEG_END', 'The JPEG does not contain a complete end marker.')
  if (offset !== bytes.length) fail('TRAILING_BYTES', 'Trailing bytes after the JPEG end marker are not allowed.')
  if (!dimensions || !sawScan) fail('INCOMPLETE_JPEG', 'The JPEG is missing a frame header or scan.')
  validateDimensions(dimensions.width, dimensions.height, limits)
  return { detectedMimeType: 'image/jpeg', ...dimensions, orientation }
}

function skipJpegScan(bytes: Uint8Array, start: number): number {
  let offset = start
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) continue
    if (offset >= bytes.length) fail('TRUNCATED_JPEG', 'The JPEG scan ends inside a marker.')
    let marker = bytes[offset++] as number
    while (marker === 0xff) {
      if (offset >= bytes.length) fail('TRUNCATED_JPEG', 'The JPEG scan ends inside a marker.')
      marker = bytes[offset++] as number
    }
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) continue
    return offset - 2
  }
  fail('TRUNCATED_JPEG', 'The JPEG scan has no terminating marker.')
}

function parseExifOrientation(bytes: Uint8Array, tiffStart: number, segmentEnd: number): number {
  if (tiffStart + 8 > segmentEnd) fail('INVALID_EXIF', 'The EXIF TIFF header is truncated.')
  const byteOrder = String.fromCharCode(bytes[tiffStart] as number, bytes[tiffStart + 1] as number)
  if (byteOrder !== 'II' && byteOrder !== 'MM') fail('INVALID_EXIF', 'The EXIF byte order is invalid.')
  const littleEndian = byteOrder === 'II'
  if (readU16(bytes, tiffStart + 2, littleEndian, segmentEnd) !== 42) fail('INVALID_EXIF', 'The EXIF TIFF marker is invalid.')
  const ifdOffset = readU32(bytes, tiffStart + 4, littleEndian, segmentEnd)
  const ifdStart = checkedRelativeEnd(tiffStart, ifdOffset, segmentEnd, 'INVALID_EXIF')
  const count = readU16(bytes, ifdStart, littleEndian, segmentEnd)
  if (count > 1_024) fail('INVALID_EXIF', 'The EXIF directory contains too many entries.')
  const entriesEnd = checkedEnd(ifdStart + 2, count * 12, segmentEnd, 'INVALID_EXIF')
  for (let index = 0; index < count; index++) {
    const entry = ifdStart + 2 + index * 12
    const tag = readU16(bytes, entry, littleEndian, entriesEnd)
    if (tag !== 0x0112) continue
    const type = readU16(bytes, entry + 2, littleEndian, entriesEnd)
    const valueCount = readU32(bytes, entry + 4, littleEndian, entriesEnd)
    if (type !== 3 || valueCount !== 1) fail('INVALID_ORIENTATION', 'The EXIF orientation has an invalid type or count.')
    const value = readU16(bytes, entry + 8, littleEndian, entriesEnd)
    if (value < 1 || value > 8) fail('INVALID_ORIENTATION', 'The EXIF orientation must be between 1 and 8.')
    return value
  }
  return 1
}

function inspectPng(bytes: Uint8Array, limits: Readonly<GalleryImageHeaderLimits>): ParsedHeader {
  let offset = 8
  let entries = 0
  let width = 0
  let height = 0
  let sawHeader = false
  let sawData = false
  let sawEnd = false

  while (offset < bytes.length) {
    if (++entries > limits.maxContainerEntries) fail('TOO_MANY_CHUNKS', 'The PNG contains too many chunks.')
    const length = readU32BE(bytes, offset, 'TRUNCATED_PNG')
    const typeStart = offset + 4
    const typeEnd = checkedEnd(typeStart, 4, bytes.length, 'TRUNCATED_PNG')
    const type = ascii(bytes, typeStart, typeEnd)
    if (!/^[A-Za-z]{4}$/.test(type)) fail('INVALID_PNG_CHUNK', 'The PNG chunk type is invalid.')
    const dataStart = typeEnd
    const dataEnd = checkedEnd(dataStart, length, bytes.length, 'TRUNCATED_PNG')
    const crcEnd = checkedEnd(dataEnd, 4, bytes.length, 'TRUNCATED_PNG')
    const expectedCrc = readU32BE(bytes, dataEnd, 'TRUNCATED_PNG')
    if (crc32(bytes.subarray(typeStart, dataEnd)) !== expectedCrc) fail('INVALID_PNG_CRC', 'The PNG chunk CRC is invalid.')

    if (entries === 1 && type !== 'IHDR') fail('INVALID_PNG_ORDER', 'IHDR must be the first PNG chunk.')
    if (type === 'IHDR') {
      if (sawHeader || length !== 13) fail('INVALID_PNG_HEADER', 'The PNG IHDR is duplicated or has an invalid length.')
      width = readU32BE(bytes, dataStart, 'TRUNCATED_PNG')
      height = readU32BE(bytes, dataStart + 4, 'TRUNCATED_PNG')
      const bitDepth = bytes[dataStart + 8] as number
      const colorType = bytes[dataStart + 9] as number
      const validDepths: Record<number, readonly number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }
      if (!validDepths[colorType]?.includes(bitDepth)) fail('INVALID_PNG_HEADER', 'The PNG bit depth and color type are incompatible.')
      if (bytes[dataStart + 10] !== 0 || bytes[dataStart + 11] !== 0 || ![0, 1].includes(bytes[dataStart + 12] as number)) {
        fail('INVALID_PNG_HEADER', 'The PNG compression, filter, or interlace method is invalid.')
      }
      sawHeader = true
      validateDimensions(width, height, limits)
    } else if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') {
      fail('ANIMATED_IMAGE_NOT_ALLOWED', 'APNG images are not allowed.')
    } else if (type === 'IDAT') {
      if (!sawHeader || sawEnd) fail('INVALID_PNG_ORDER', 'PNG image data is out of order.')
      sawData = true
    } else if (type === 'IEND') {
      if (length !== 0 || !sawData) fail('INVALID_PNG_END', 'The PNG IEND is invalid or image data is missing.')
      sawEnd = true
      offset = crcEnd
      break
    }
    offset = crcEnd
  }

  if (!sawHeader || !sawData || !sawEnd) fail('INCOMPLETE_PNG', 'The PNG container is incomplete.')
  if (offset !== bytes.length) fail('TRAILING_BYTES', 'Trailing bytes after PNG IEND are not allowed.')
  return { detectedMimeType: 'image/png', width, height, orientation: 1 }
}

function inspectWebP(bytes: Uint8Array, limits: Readonly<GalleryImageHeaderLimits>): ParsedHeader {
  if (bytes.length < 20) fail('TRUNCATED_WEBP', 'The WebP container is truncated.')
  const riffSize = readU32LE(bytes, 4, 'TRUNCATED_WEBP')
  if (riffSize < 12 || riffSize + 8 !== bytes.length) fail('INVALID_WEBP_LENGTH', 'The WebP RIFF length does not match the file.')

  let offset = 12
  let entries = 0
  let dimensions: { width: number; height: number } | null = null
  let sawImage = false
  let sawExtended = false

  while (offset < bytes.length) {
    if (++entries > limits.maxContainerEntries) fail('TOO_MANY_CHUNKS', 'The WebP contains too many chunks.')
    const headerEnd = checkedEnd(offset, 8, bytes.length, 'TRUNCATED_WEBP')
    const type = ascii(bytes, offset, offset + 4)
    const length = readU32LE(bytes, offset + 4, 'TRUNCATED_WEBP')
    const dataStart = headerEnd
    const dataEnd = checkedEnd(dataStart, length, bytes.length, 'TRUNCATED_WEBP')
    const paddedEnd = checkedEnd(dataEnd, length % 2, bytes.length, 'TRUNCATED_WEBP')
    if (length % 2 === 1 && bytes[dataEnd] !== 0) fail('INVALID_WEBP_PADDING', 'The WebP chunk padding byte must be zero.')

    if (type === 'ANIM' || type === 'ANMF') fail('ANIMATED_IMAGE_NOT_ALLOWED', 'Animated WebP images are not allowed.')
    if (type === 'VP8X') {
      if (sawExtended || entries !== 1 || length !== 10) fail('INVALID_WEBP_HEADER', 'The WebP extended header is invalid.')
      sawExtended = true
      if (((bytes[dataStart] as number) & 0x02) !== 0) fail('ANIMATED_IMAGE_NOT_ALLOWED', 'Animated WebP images are not allowed.')
      const width = 1 + readU24LE(bytes, dataStart + 4, dataEnd)
      const height = 1 + readU24LE(bytes, dataStart + 7, dataEnd)
      dimensions = { width, height }
      validateDimensions(width, height, limits)
    } else if (type === 'VP8 ') {
      if (sawImage || length < 10) fail('INVALID_WEBP_IMAGE', 'The lossy WebP image chunk is invalid.')
      if (bytes[dataStart + 3] !== 0x9d || bytes[dataStart + 4] !== 0x01 || bytes[dataStart + 5] !== 0x2a) {
        fail('INVALID_WEBP_IMAGE', 'The lossy WebP frame signature is invalid.')
      }
      const width = readU16LE(bytes, dataStart + 6, dataEnd) & 0x3fff
      const height = readU16LE(bytes, dataStart + 8, dataEnd) & 0x3fff
      if (!dimensions) dimensions = { width, height }
      else if (dimensions.width !== width || dimensions.height !== height) fail('WEBP_DIMENSION_MISMATCH', 'WebP canvas and frame dimensions differ.')
      sawImage = true
    } else if (type === 'VP8L') {
      if (sawImage || length < 5 || bytes[dataStart] !== 0x2f) fail('INVALID_WEBP_IMAGE', 'The lossless WebP image chunk is invalid.')
      const b1 = bytes[dataStart + 1] as number
      const b2 = bytes[dataStart + 2] as number
      const b3 = bytes[dataStart + 3] as number
      const b4 = bytes[dataStart + 4] as number
      const width = 1 + b1 + ((b2 & 0x3f) << 8)
      const height = 1 + (b2 >> 6) + (b3 << 2) + ((b4 & 0x0f) << 10)
      if (!dimensions) dimensions = { width, height }
      else if (dimensions.width !== width || dimensions.height !== height) fail('WEBP_DIMENSION_MISMATCH', 'WebP canvas and frame dimensions differ.')
      sawImage = true
    }
    offset = paddedEnd
  }

  if (offset !== bytes.length || !sawImage || !dimensions) fail('INCOMPLETE_WEBP', 'The WebP container has no complete image chunk.')
  validateDimensions(dimensions.width, dimensions.height, limits)
  return { detectedMimeType: 'image/webp', ...dimensions, orientation: 1 }
}

function validateDimensions(width: number, height: number, limits: Readonly<GalleryImageHeaderLimits>): number {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    fail('INVALID_DIMENSIONS', 'Image dimensions must be positive safe integers.')
  }
  if (width > limits.maxWidth || height > limits.maxHeight) fail('DIMENSIONS_TOO_LARGE', 'Image dimensions exceed the inspection limits.')
  const pixels = width * height
  if (!Number.isSafeInteger(pixels) || pixels > limits.maxPixels) fail('PIXEL_LIMIT_EXCEEDED', 'Image pixels exceed the inspection limit.')
  return pixels
}

function validateLimits(limits: Readonly<GalleryImageHeaderLimits>): void {
  for (const value of [limits.maxFileBytes, limits.maxWidth, limits.maxHeight, limits.maxPixels, limits.maxContainerEntries]) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('Gallery image header limits must be positive safe integers.')
  }
}

function isStartOfFrame(marker: number): boolean {
  return [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)
}

function isWebP(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && matchesAscii(bytes, 0, 'RIFF') && matchesAscii(bytes, 8, 'WEBP')
}

function hasPrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return prefix.every((value, index) => bytes[index] === value)
}

function matchesAscii(bytes: Uint8Array, offset: number, value: string): boolean {
  if (offset + value.length > bytes.length) return false
  for (let index = 0; index < value.length; index++) if (bytes[offset + index] !== value.charCodeAt(index)) return false
  return true
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  if (start < 0 || end < start || end > bytes.length) fail('TRUNCATED_CONTAINER', 'Container text is out of bounds.')
  return String.fromCharCode(...bytes.subarray(start, end))
}

function checkedEnd(start: number, length: number, bound: number, code: string): number {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length < 0 || start > bound || length > bound - start) {
    fail(code, 'A container length points outside the file.')
  }
  return start + length
}

function checkedRelativeEnd(start: number, relative: number, bound: number, code: string): number {
  return checkedEnd(start, relative, bound, code)
}

function readU16BE(bytes: Uint8Array, offset: number, code: string): number {
  checkedEnd(offset, 2, bytes.length, code)
  return ((bytes[offset] as number) << 8) | (bytes[offset + 1] as number)
}

function readU16LE(bytes: Uint8Array, offset: number, bound: number): number {
  checkedEnd(offset, 2, bound, 'TRUNCATED_CONTAINER')
  return (bytes[offset] as number) | ((bytes[offset + 1] as number) << 8)
}

function readU24LE(bytes: Uint8Array, offset: number, bound: number): number {
  checkedEnd(offset, 3, bound, 'TRUNCATED_CONTAINER')
  return (bytes[offset] as number) | ((bytes[offset + 1] as number) << 8) | ((bytes[offset + 2] as number) << 16)
}

function readU32BE(bytes: Uint8Array, offset: number, code: string): number {
  checkedEnd(offset, 4, bytes.length, code)
  return (((bytes[offset] as number) * 0x1000000)
    + ((bytes[offset + 1] as number) << 16)
    + ((bytes[offset + 2] as number) << 8)
    + (bytes[offset + 3] as number)) >>> 0
}

function readU32LE(bytes: Uint8Array, offset: number, code: string): number {
  checkedEnd(offset, 4, bytes.length, code)
  return ((bytes[offset] as number)
    + ((bytes[offset + 1] as number) << 8)
    + ((bytes[offset + 2] as number) << 16)
    + ((bytes[offset + 3] as number) * 0x1000000)) >>> 0
}

function readU16(bytes: Uint8Array, offset: number, little: boolean, bound: number): number {
  checkedEnd(offset, 2, bound, 'INVALID_EXIF')
  return little
    ? (bytes[offset] as number) | ((bytes[offset + 1] as number) << 8)
    : ((bytes[offset] as number) << 8) | (bytes[offset + 1] as number)
}

function readU32(bytes: Uint8Array, offset: number, little: boolean, bound: number): number {
  checkedEnd(offset, 4, bound, 'INVALID_EXIF')
  return little
    ? (((bytes[offset] as number)
      + ((bytes[offset + 1] as number) << 8)
      + ((bytes[offset + 2] as number) << 16)
      + ((bytes[offset + 3] as number) * 0x1000000)) >>> 0)
    : ((((bytes[offset] as number) * 0x1000000)
      + ((bytes[offset + 1] as number) << 16)
      + ((bytes[offset + 2] as number) << 8)
      + (bytes[offset + 3] as number)) >>> 0)
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function fail(code: string, message: string): never {
  throw new GalleryImageHeaderInspectionError(code, message)
}
