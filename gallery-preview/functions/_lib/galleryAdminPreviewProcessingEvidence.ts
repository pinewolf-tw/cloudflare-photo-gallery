import { inspectGalleryImageHeaders } from './galleryImageHeaderInspector.ts'
import {
  buildGalleryAdminPreviewObjectKey,
  isCanonicalGalleryAdminPreviewAttemptId,
  isCanonicalGalleryPhotoId,
} from './galleryAdminPreviewModel.ts'

const MAX_THUMBNAIL_BYTES = 4 * 1024 * 1024
const SHA256_PATTERN = /^[0-9a-f]{64}$/u
const SOURCE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])
const WEBP_IMAGE_CHUNKS = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH'])

export interface GalleryAdminPreviewProcessingEvidence {
  readonly kind: 'VALIDATED_PROCESSING_EVIDENCE'
  readonly photoId: string
  readonly version: 2
  readonly revision: 1
  readonly attemptId: string
  readonly exactObjectKey: string
  readonly claimedSourceSha256: string
  readonly verifiedSourceSha256: string
  readonly source: Readonly<{
    detectedMimeType: 'image/jpeg' | 'image/png' | 'image/webp'
    width: number
    height: number
    orientation: number
    isAnimated: false
  }>
  readonly thumbnail: Readonly<{
    mimeType: 'image/webp'
    validationScope: 'CONTAINER_HEADER_AND_METADATA_ONLY'
    byteLength: number
    width: number
    height: number
  }>
}

const evidenceBytes = new WeakMap<object, Uint8Array>()

export async function createGalleryAdminPreviewProcessingEvidence(
  input: unknown,
): Promise<GalleryAdminPreviewProcessingEvidence> {
  const snapshot = snapshotInput(input)
  const inspection = await inspectGalleryImageHeaders(snapshot.thumbnailBytes, {
    maxFileBytes: MAX_THUMBNAIL_BYTES,
    maxWidth: 480,
    maxHeight: 480,
    maxPixels: 480 * 480,
    maxContainerEntries: 4_096,
  })
  if (inspection.detectedMimeType !== 'image/webp' || inspection.isAnimated
    || inspection.width !== snapshot.thumbnailWidth
    || inspection.height !== snapshot.thumbnailHeight) {
    throw new TypeError('Thumbnail bytes do not match the declared static WebP metadata.')
  }
  assertMetadataFreeWebP(snapshot.thumbnailBytes)

  const source = Object.freeze({
    detectedMimeType: snapshot.sourceMimeType,
    width: snapshot.sourceWidth,
    height: snapshot.sourceHeight,
    orientation: snapshot.sourceOrientation,
    isAnimated: false as const,
  })
  const thumbnail = Object.freeze({
    mimeType: 'image/webp' as const,
    validationScope: 'CONTAINER_HEADER_AND_METADATA_ONLY' as const,
    byteLength: snapshot.thumbnailBytes.byteLength,
    width: snapshot.thumbnailWidth,
    height: snapshot.thumbnailHeight,
  })
  const evidence = Object.freeze({
    kind: 'VALIDATED_PROCESSING_EVIDENCE' as const,
    photoId: snapshot.photoId,
    version: 2 as const,
    revision: 1 as const,
    attemptId: snapshot.attemptId,
    exactObjectKey: snapshot.exactObjectKey,
    claimedSourceSha256: snapshot.claimedSourceSha256,
    verifiedSourceSha256: snapshot.verifiedSourceSha256,
    source,
    thumbnail,
  })
  evidenceBytes.set(evidence, snapshot.thumbnailBytes)
  return evidence
}

export function isGalleryAdminPreviewProcessingEvidence(
  value: unknown,
): value is GalleryAdminPreviewProcessingEvidence {
  return typeof value === 'object' && value !== null && evidenceBytes.has(value)
}

export function readGalleryAdminPreviewProcessingEvidenceBytes(
  evidence: GalleryAdminPreviewProcessingEvidence,
): ArrayBuffer {
  const bytes = evidenceBytes.get(evidence)
  if (!bytes) throw new TypeError('Untrusted processing evidence.')
  return bytes.slice().buffer
}

interface ProcessingSnapshot {
  photoId: string
  attemptId: string
  exactObjectKey: string
  claimedSourceSha256: string
  verifiedSourceSha256: string
  sourceMimeType: 'image/jpeg' | 'image/png' | 'image/webp'
  sourceWidth: number
  sourceHeight: number
  sourceOrientation: number
  thumbnailBytes: Uint8Array
  thumbnailWidth: number
  thumbnailHeight: number
}

function snapshotInput(input: unknown): ProcessingSnapshot {
  const root = exactRecord(input, ['claim', 'version', 'revision', 'processing'])
  const claim = exactRecord(root.claim, [
    'photoId', 'expectedCreatedAt', 'attemptId', 'exactObjectKey',
    'claimedSourceSha256', 'updatedAt',
  ], ['executorReport'])
  const processing = exactRecord(root.processing, ['source', 'metadataStripped', 'thumbnail'])
  const source = exactRecord(processing.source, [
    'detectedMimeType', 'width', 'height', 'orientation', 'isAnimated', 'sha256',
  ])
  const thumbnail = exactRecord(processing.thumbnail, ['bytes', 'mimeType', 'width', 'height'])

  if (root.version !== 2 || root.revision !== 1
    || !isCanonicalGalleryPhotoId(claim.photoId)
    || !isCanonicalGalleryAdminPreviewAttemptId(claim.attemptId)
    || claim.exactObjectKey !== buildGalleryAdminPreviewObjectKey(claim.photoId, 2, claim.attemptId)
    || !SHA256_PATTERN.test(stringValue(claim.claimedSourceSha256))
    || !canonicalTimestamp(claim.expectedCreatedAt) || !canonicalTimestamp(claim.updatedAt)
    || (claim.updatedAt as string) < (claim.expectedCreatedAt as string)
    || (claim.executorReport !== undefined && ![
      'NONE', 'PRE_DISPATCH_REPORTED', 'ROLLBACK_REPORTED',
      'COMMIT_THEN_THROW_REPORTED', 'CAS_ZERO_ROW_REPORTED',
    ].includes(stringValue(claim.executorReport)))) {
    throw new TypeError('Invalid trusted Claim snapshot.')
  }
  if (processing.metadataStripped !== true
    || !SOURCE_MIME_TYPES.has(stringValue(source.detectedMimeType))
    || !positiveSafeInteger(source.width) || !positiveSafeInteger(source.height)
    || !Number.isSafeInteger(source.orientation) || (source.orientation as number) < 1
    || (source.orientation as number) > 8 || source.isAnimated !== false
    || !SHA256_PATTERN.test(stringValue(source.sha256))
    || source.sha256 !== claim.claimedSourceSha256) {
    throw new TypeError('Invalid trusted processing result.')
  }
  if (thumbnail.mimeType !== 'image/webp'
    || !positiveSafeInteger(thumbnail.width) || !positiveSafeInteger(thumbnail.height)
    || (thumbnail.width as number) > 480 || (thumbnail.height as number) > 480) {
    throw new TypeError('Invalid thumbnail metadata.')
  }
  const thumbnailBytes = copyBytes(thumbnail.bytes)
  if (thumbnailBytes.byteLength < 1 || thumbnailBytes.byteLength > MAX_THUMBNAIL_BYTES) {
    throw new TypeError('Thumbnail byte length is outside the allowed range.')
  }
  return {
    photoId: claim.photoId as string,
    attemptId: claim.attemptId as string,
    exactObjectKey: claim.exactObjectKey as string,
    claimedSourceSha256: claim.claimedSourceSha256 as string,
    verifiedSourceSha256: source.sha256 as string,
    sourceMimeType: source.detectedMimeType as ProcessingSnapshot['sourceMimeType'],
    sourceWidth: source.width as number,
    sourceHeight: source.height as number,
    sourceOrientation: source.orientation as number,
    thumbnailBytes,
    thumbnailWidth: thumbnail.width as number,
    thumbnailHeight: thumbnail.height as number,
  }
}

function exactRecord(
  value: unknown,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = [],
): Record<string, unknown> {
  try {
    if (typeof value !== 'object' || value === null) throw new TypeError('Expected a plain object.')
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError('Unexpected object prototype.')
    const allowed = new Set([...requiredKeys, ...optionalKeys])
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const keys = Reflect.ownKeys(descriptors)
    if (keys.some((key) => typeof key !== 'string' || !allowed.has(key))) throw new TypeError('Unexpected property.')
    for (const key of requiredKeys) if (!keys.includes(key)) throw new TypeError('Missing property.')
    const snapshot: Record<string, unknown> = {}
    for (const key of keys) {
      const descriptor = descriptors[key as keyof typeof descriptors]
      if (!descriptor || !('value' in descriptor) || descriptor.enumerable !== true) {
        throw new TypeError('Accessor or hidden properties are not allowed.')
      }
      snapshot[key as string] = descriptor.value
    }
    return snapshot
  } catch {
    throw new TypeError('Malformed processing evidence input.')
  }
}

function copyBytes(value: unknown): Uint8Array {
  try {
    if (value instanceof ArrayBuffer && Object.getPrototypeOf(value) === ArrayBuffer.prototype) {
      return new Uint8Array(value.slice(0))
    }
    if (value instanceof Uint8Array && Object.getPrototypeOf(value) === Uint8Array.prototype) {
      return Uint8Array.from(value)
    }
  } catch {
    throw new TypeError('Malformed thumbnail bytes.')
  }
  throw new TypeError('Thumbnail bytes must be an ArrayBuffer or Uint8Array.')
}

function assertMetadataFreeWebP(bytes: Uint8Array): void {
  let offset = 12
  let sawExtended = false
  let extendedFlags = 0
  let sawAlpha = false
  let sawImage = false
  while (offset < bytes.length) {
    const type = String.fromCharCode(...bytes.subarray(offset, offset + 4))
    const length = readU32LE(bytes, offset + 4)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (!WEBP_IMAGE_CHUNKS.has(type) || dataEnd > bytes.length) {
      throw new TypeError('WebP metadata or unsupported chunks are not allowed.')
    }
    if (type === 'VP8X' && ((bytes[dataStart] as number) & 0x2c) !== 0) {
      throw new TypeError('WebP metadata flags are not allowed.')
    }
    if (type === 'VP8X') {
      if (sawExtended || sawAlpha || sawImage || offset !== 12) throw new TypeError('Invalid WebP chunk order.')
      sawExtended = true
      extendedFlags = bytes[dataStart] as number
    } else if (type === 'ALPH') {
      if (!sawExtended || sawAlpha || sawImage || (extendedFlags & 0x10) === 0) {
        throw new TypeError('Invalid WebP alpha chunk combination.')
      }
      sawAlpha = true
    } else if (type === 'VP8 ' || type === 'VP8L') {
      if (sawImage || (sawAlpha && type !== 'VP8 ')) throw new TypeError('Invalid WebP image chunk combination.')
      sawImage = true
    }
    offset = dataEnd + (length % 2)
  }
  if (!sawImage) throw new TypeError('WebP image chunk is missing.')
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 4 > bytes.length) throw new TypeError('Truncated WebP chunk.')
  return ((bytes[offset] as number)
    + ((bytes[offset + 1] as number) << 8)
    + ((bytes[offset + 2] as number) << 16)
    + ((bytes[offset + 3] as number) * 0x1000000)) >>> 0
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function positiveSafeInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) > 0
}

function canonicalTimestamp(value: unknown): boolean {
  return typeof value === 'string'
    && /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/u.test(value)
    && new Date(value).toISOString() === value
}
