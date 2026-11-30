import { GALLERY_IMAGE_MAX_FILE_BYTES } from '../../../gallery-image-worker/src/protocol.ts'
import {
  GalleryImageHeaderInspectionError,
  inspectGalleryImageHeaders,
} from './galleryImageHeaderInspector.ts'
import { isCanonicalGalleryPhotoId } from './galleryAdminPreviewModel.ts'
import type { GalleryAdminPreviewSourceIdentity } from './galleryAdminPreviewRepository.ts'

const UUID_V4 = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const ORIGINAL_KEY = new RegExp(`^originals/(submission_${UUID_V4})/(photo_${UUID_V4})/(object_${UUID_V4})$`, 'u')
const SHA256 = /^[0-9a-f]{64}$/u

export interface GalleryAdminPreviewOriginalReadResult {
  readonly kind: 'VALIDATED_PRIVATE_ORIGINAL'
  readonly source: GalleryAdminPreviewSourceIdentity
  readonly bytes: ArrayBuffer
}

export type GalleryAdminPreviewOriginalFailureKind =
  | 'SOURCE_MISSING'
  | 'SOURCE_READ_UNAVAILABLE'
  | 'SOURCE_INTEGRITY_MISMATCH'
  | 'SOURCE_IDENTITY_MISMATCH'
  | 'INVALID_READER_CONTEXT'
  | 'UNKNOWN_FAILURE'

export interface GalleryAdminPreviewOriginalFailure {
  readonly kind: 'SEALED_ADMIN_PREVIEW_ORIGINAL_FAILURE'
}

export interface GalleryAdminPreviewOriginalFailureRecord {
  readonly failureKind: GalleryAdminPreviewOriginalFailureKind
  readonly sourceIdentityTrusted: boolean
  readonly photoId: string | null
  readonly originalObjectKey: string | null
  readonly originalSha256: string | null
  readonly originalMimeType: GalleryAdminPreviewSourceIdentity['originalMimeType'] | null
}

type SourceSnapshot = Readonly<{
  photoId: string
  photoStatus: 'pending'
  originalObjectKey: string
  originalSha256: string
  originalMimeType: GalleryAdminPreviewSourceIdentity['originalMimeType']
}>

export class GalleryAdminPreviewOriginalReader {
  private readonly getObject: R2Bucket['get']
  private readonly failures = new WeakMap<object, GalleryAdminPreviewOriginalFailureRecord>()

  constructor(bucket: R2Bucket) {
    let getObject: unknown
    try {
      getObject = bucket?.get
    } catch {
      throw new TypeError('A private R2 bucket is required.')
    }
    if (typeof getObject !== 'function') throw new TypeError('A private R2 bucket is required.')
    try {
      const boundGetObject = Function.prototype.bind.call(getObject, bucket)
      if (typeof boundGetObject !== 'function') throw new TypeError('A private R2 bucket is required.')
      this.getObject = boundGetObject as R2Bucket['get']
    } catch {
      throw new TypeError('A private R2 bucket is required.')
    }
  }

  async read(sourceValue: unknown): Promise<GalleryAdminPreviewOriginalReadResult> {
    let source: SourceSnapshot
    try {
      source = snapshotSourceFields(sourceValue)
    } catch {
      throw new TypeError('Invalid Gallery Admin Preview original reader context.')
    }
    if (!sourceKeyMatches(source)) {
      throw this.sealFailure('SOURCE_IDENTITY_MISMATCH', source, false)
    }
    let object: R2ObjectBody | null
    try {
      object = await this.getObject(source.originalObjectKey)
    } catch {
      throw this.sealFailure('SOURCE_READ_UNAVAILABLE', source, true)
    }
    if (object === null) throw this.sealFailure('SOURCE_MISSING', source, true)
    if (typeof object !== 'object') throw this.sealFailure('SOURCE_INTEGRITY_MISMATCH', source, true)
    let size: unknown
    try {
      size = object.size
    } catch {
      throw this.sealFailure('UNKNOWN_FAILURE', source, true)
    }
    if (!Number.isSafeInteger(size) || (size as number) < 1 || (size as number) > GALLERY_IMAGE_MAX_FILE_BYTES) {
      throw this.sealFailure('SOURCE_INTEGRITY_MISMATCH', source, true)
    }
    let readBody: (() => Promise<ArrayBuffer>)
    try {
      if (typeof object.arrayBuffer !== 'function') {
        throw this.sealFailure('SOURCE_INTEGRITY_MISMATCH', source, true)
      }
      readBody = object.arrayBuffer.bind(object)
    } catch (error) {
      if (this.verifyFailure(error)) throw error
      throw this.sealFailure('UNKNOWN_FAILURE', source, true)
    }
    let returned: ArrayBuffer
    try {
      returned = await readBody()
    } catch {
      throw this.sealFailure('SOURCE_READ_UNAVAILABLE', source, true)
    }
    if (!(returned instanceof ArrayBuffer) || Object.getPrototypeOf(returned) !== ArrayBuffer.prototype) {
      throw this.sealFailure('SOURCE_INTEGRITY_MISMATCH', source, true)
    }
    let bytes: ArrayBuffer
    try {
      bytes = returned.slice(0)
    } catch {
      throw this.sealFailure('UNKNOWN_FAILURE', source, true)
    }
    if (bytes.byteLength !== size || bytes.byteLength < 1 || bytes.byteLength > GALLERY_IMAGE_MAX_FILE_BYTES) {
      throw this.sealFailure('SOURCE_INTEGRITY_MISMATCH', source, true)
    }
    let inspected
    try {
      inspected = await inspectGalleryImageHeaders(bytes, {
        maxFileBytes: GALLERY_IMAGE_MAX_FILE_BYTES,
        maxWidth: 12_000,
        maxHeight: 12_000,
        maxPixels: 40_000_000,
        maxContainerEntries: 4_096,
      })
    } catch (error) {
      throw this.sealFailure(
        error instanceof GalleryImageHeaderInspectionError
          ? 'SOURCE_INTEGRITY_MISMATCH'
          : 'UNKNOWN_FAILURE',
        source,
        true,
      )
    }
    if (inspected.sha256 !== source.originalSha256
      || inspected.detectedMimeType !== source.originalMimeType) {
      throw this.sealFailure('SOURCE_INTEGRITY_MISMATCH', source, true)
    }
    return Object.freeze({
      kind: 'VALIDATED_PRIVATE_ORIGINAL' as const,
      source,
      bytes: bytes.slice(0),
    })
  }

  verifyFailure(value: unknown): value is GalleryAdminPreviewOriginalFailure {
    return typeof value === 'object' && value !== null && this.failures.has(value)
  }

  readFailure(failure: GalleryAdminPreviewOriginalFailure): GalleryAdminPreviewOriginalFailureRecord {
    const record = this.failures.get(failure)
    if (!record) throw new TypeError('Untrusted Gallery Admin Preview original failure.')
    return copyFailureRecord(record)
  }

  private sealFailure(
    failureKind: GalleryAdminPreviewOriginalFailureKind,
    source: SourceSnapshot | null,
    sourceIdentityTrusted: boolean,
  ): GalleryAdminPreviewOriginalFailure & TypeError {
    const failureValue = new TypeError('Gallery admin preview original read failed.')
    Object.defineProperty(failureValue, 'kind', {
      value: 'SEALED_ADMIN_PREVIEW_ORIGINAL_FAILURE',
      enumerable: true,
      configurable: false,
      writable: false,
    })
    const failure = Object.freeze(failureValue) as GalleryAdminPreviewOriginalFailure & TypeError
    const record = Object.freeze({
      failureKind,
      sourceIdentityTrusted,
      photoId: source?.photoId ?? null,
      originalObjectKey: source?.originalObjectKey ?? null,
      originalSha256: source?.originalSha256 ?? null,
      originalMimeType: source?.originalMimeType ?? null,
    })
    this.failures.set(failure, record)
    return failure
  }
}

function snapshotSourceFields(value: unknown): SourceSnapshot {
  const source = exactRecord(value, [
    'photoId', 'photoStatus', 'originalObjectKey', 'originalSha256', 'originalMimeType',
  ])
  if (!isCanonicalGalleryPhotoId(source.photoId) || source.photoStatus !== 'pending'
    || typeof source.originalObjectKey !== 'string'
    || typeof source.originalSha256 !== 'string' || !SHA256.test(source.originalSha256)
    || !['image/jpeg', 'image/png', 'image/webp'].includes(source.originalMimeType as string)) {
    throw new TypeError('Invalid authoritative source identity.')
  }
  return Object.freeze({
    photoId: source.photoId,
    photoStatus: 'pending' as const,
    originalObjectKey: source.originalObjectKey,
    originalSha256: source.originalSha256,
    originalMimeType: source.originalMimeType,
  }) as SourceSnapshot
}

function sourceKeyMatches(source: SourceSnapshot): boolean {
  const key = ORIGINAL_KEY.exec(source.originalObjectKey)
  return key !== null && key[2] === source.photoId
}

function copyFailureRecord(
  record: GalleryAdminPreviewOriginalFailureRecord,
): GalleryAdminPreviewOriginalFailureRecord {
  return Object.freeze({
    failureKind: record.failureKind,
    sourceIdentityTrusted: record.sourceIdentityTrusted,
    photoId: record.photoId,
    originalObjectKey: record.originalObjectKey,
    originalSha256: record.originalSha256,
    originalMimeType: record.originalMimeType,
  })
}

function exactRecord(value: unknown, fields: readonly string[]): Record<string, unknown> {
  try {
    if (typeof value !== 'object' || value === null) throw new TypeError()
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError()
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const keys = Reflect.ownKeys(descriptors)
    if (keys.length !== fields.length || keys.some((key) => typeof key !== 'string' || !fields.includes(key))) {
      throw new TypeError()
    }
    const snapshot: Record<string, unknown> = {}
    for (const field of fields) {
      const descriptor = descriptors[field]
      if (!descriptor || descriptor.enumerable !== true || !('value' in descriptor)) throw new TypeError()
      snapshot[field] = descriptor.value
    }
    return snapshot
  } catch {
    throw new TypeError('Malformed authoritative source identity.')
  }
}
