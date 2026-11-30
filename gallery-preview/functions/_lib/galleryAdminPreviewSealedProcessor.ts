import { isValidGalleryPhotographerName } from '../../../gallery-image-worker/src/protocol.ts'
import { formatGalleryWatermark } from '../../../src/gallery/policy.ts'
import type { GalleryValidatedImage } from '../../../src/gallery/imageProcessor.ts'
import { isCanonicalGalleryPhotoId } from './galleryAdminPreviewModel.ts'
import {
  GalleryAdminPreviewRepositoryError,
  type GalleryAdminPreviewProcessingContextReader,
  type GetPendingPhotoProcessingContextResult,
} from './galleryAdminPreviewRepository.ts'
import {
  createGalleryAdminPreviewProcessingEvidence,
  type GalleryAdminPreviewProcessingEvidence,
} from './galleryAdminPreviewProcessingEvidence.ts'
import {
  createGalleryAdminPreviewProcessingSession,
  type GalleryAdminPreviewProcessingSession,
} from './galleryAdminPreviewProcessingSession.ts'
import type {
  GalleryAdminPreviewOriginalFailure,
  GalleryAdminPreviewOriginalFailureRecord,
  GalleryAdminPreviewOriginalReadResult,
  GalleryAdminPreviewOriginalReader,
} from './galleryAdminPreviewOriginalReader.ts'
import {
  GalleryImageWorkerClientError,
  type GalleryImageWorkerClient,
  type GalleryImageWorkerProcessRequest,
  type GalleryImageWorkerValidateRequest,
} from './galleryImageWorkerClient.ts'

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/u

export const GALLERY_ADMIN_PREVIEW_PROCESSOR_FAILURE_EVIDENCE_STATUS =
  'LOCAL_ONLY_NOT_AUTHORITY_CAPABILITY' as const

export type GalleryAdminPreviewSealedProcessorErrorCode =
  | 'NOT_ELIGIBLE'
  | 'READ_UNAVAILABLE'
  | 'SOURCE_UNAVAILABLE'
  | 'PROCESSING_UNAVAILABLE'
  | 'WORKER_UNAVAILABLE'
  | 'WORKER_REJECTED'
  | 'DECODE_VALIDATION_FAILED'
  | 'STATE_CHANGED'
  | 'DATA_INTEGRITY_FAILURE'

export class GalleryAdminPreviewSealedProcessorError extends Error {
  readonly code: GalleryAdminPreviewSealedProcessorErrorCode
  readonly prePublicationAttemptId?: string

  constructor(code: GalleryAdminPreviewSealedProcessorErrorCode, cause?: GalleryImageWorkerClientError, prePublicationAttemptId?: string) {
    super('Gallery admin preview sealed processing failed.', { cause })
    this.name = 'GalleryAdminPreviewSealedProcessorError'
    this.code = code
    this.prePublicationAttemptId = prePublicationAttemptId
  }
}

export interface GalleryAdminPreviewSealedCapability {
  readonly kind: 'SEALED_ADMIN_PREVIEW_PROCESSING_CAPABILITY'
}

export interface GalleryAdminPreviewSealedProcessingRecord {
  readonly photoId: string
  readonly version: 2
  readonly revision: 1
  readonly attemptId: string
  readonly exactObjectKey: string
  readonly originalObjectKey: string
  readonly originalSha256: string
  readonly photographerName: string
  readonly thumbnailSha256: string
  readonly thumbnail: Readonly<{
    readonly bytes: ArrayBuffer
    readonly mimeType: 'image/webp'
    readonly width: number
    readonly height: number
  }>
  readonly decoded: Readonly<{
    readonly decoder: 'cloudflare-images'
    readonly probeFormat: 'image/webp'
    readonly sha256: string
  }>
  readonly evidence: GalleryAdminPreviewProcessingEvidence
  readonly finalSession: GalleryAdminPreviewProcessingSession
}

export interface GalleryAdminPreviewProcessorFailureEvidence {
  readonly kind: 'SEALED_ADMIN_PREVIEW_PROCESSOR_FAILURE_EVIDENCE'
}

export interface GalleryAdminPreviewProcessorFailureEvidenceRecord {
  readonly photoId: string
  readonly version: 2
  readonly revision: 1
  readonly attemptId: string
  readonly exactObjectKey: string
  readonly claimedSourceSha256: string
  readonly expectedCreatedAt: string
  readonly attemptCreatedAt: string
  readonly readerFailureKind: 'SOURCE_MISSING' | 'SOURCE_READ_UNAVAILABLE'
  readonly failureStage: 'ORIGINAL_READ'
  readonly classification: 'SOURCE_UNAVAILABLE'
  readonly r2PreviewEffect: 'NONE_CONFIRMED'
}

export interface GalleryAdminPreviewSealedProcessorDependencies {
  readonly contextReader: GalleryAdminPreviewProcessingContextReader
  readonly originalReader: Pick<GalleryAdminPreviewOriginalReader, 'read' | 'verifyFailure' | 'readFailure'>
  readonly imageWorker: Pick<GalleryImageWorkerClient, 'process' | 'validate'>
  readonly nextRequestId: () => string
}

export interface GalleryAdminPreviewSealedProcessor {
  process(photoId: string): Promise<GalleryAdminPreviewSealedCapability>
  verify(capability: unknown): capability is GalleryAdminPreviewSealedCapability
  read(capability: GalleryAdminPreviewSealedCapability): GalleryAdminPreviewSealedProcessingRecord
  verifyFailureEvidence(value: unknown): value is GalleryAdminPreviewProcessorFailureEvidence
  readFailureEvidence(
    evidence: GalleryAdminPreviewProcessorFailureEvidence,
  ): GalleryAdminPreviewProcessorFailureEvidenceRecord
}

interface ContextSnapshot {
  photographerName: string
  session: GalleryAdminPreviewProcessingSession
}

interface ProcessSnapshot {
  source: GalleryValidatedImage
  metadataStripped: true
  watermarkText: string
  thumbnail: Readonly<{ bytes: ArrayBuffer; mimeType: 'image/webp'; width: number; height: number }>
}

interface StoredRecord {
  record: Omit<GalleryAdminPreviewSealedProcessingRecord, 'thumbnail'>
  thumbnailBytes: Uint8Array
}

export function createGalleryAdminPreviewSealedProcessor(
  dependencies: Readonly<GalleryAdminPreviewSealedProcessorDependencies>,
): GalleryAdminPreviewSealedProcessor {
  // Binding fixes one dependency object for the whole attempt. JavaScript callable shape alone cannot prove
  // provenance, so the closed composition root must still construct this processor with the formal reader.
  const readContext = bindMethod(dependencies.contextReader, 'getPendingPhotoProcessingContext')
  const readOriginal = bindMethod(dependencies.originalReader, 'read')
  const verifyOriginalFailure = bindMethod(dependencies.originalReader, 'verifyFailure')
  const readOriginalFailure = bindMethod(dependencies.originalReader, 'readFailure')
  const processImage = bindMethod(dependencies.imageWorker, 'process')
  const validateImage = bindMethod(dependencies.imageWorker, 'validate')
  if (typeof dependencies.nextRequestId !== 'function') throw new TypeError('A trusted request ID generator is required.')
  const nextRequestId = dependencies.nextRequestId
  const records = new WeakMap<object, StoredRecord>()
  const failureEvidenceRecords = new WeakMap<object, GalleryAdminPreviewProcessorFailureEvidenceRecord>()

  async function process(photoId: string): Promise<GalleryAdminPreviewSealedCapability> {
    if (!isCanonicalGalleryPhotoId(photoId)) fail('DATA_INTEGRITY_FAILURE')
    const initial = await authoritativeContext(readContext, photoId, false)

    let originalValue!: GalleryAdminPreviewOriginalReadResult
    try {
      originalValue = await readOriginal(initial.session.source)
    } catch (error) {
      await handleOriginalFailure(error, initial, photoId, readContext, verifyOriginalFailure,
        readOriginalFailure, failureEvidenceRecords)
    }

    let original: GalleryAdminPreviewOriginalReadResult
    try {
      original = snapshotOriginal(originalValue, initial.session)
      if (await sha256(original.bytes) !== initial.session.source.originalSha256) throw new TypeError()
    } catch {
      fail('SOURCE_UNAVAILABLE')
    }

    const processRequestId = trustedRequestId(nextRequestId)
    let processed: ProcessSnapshot
    try {
      processed = snapshotProcessingResult(await processImage({
        requestId: processRequestId,
        input: {
          bytes: original.bytes.slice(0),
          declaredMimeType: initial.session.source.originalMimeType,
          originalFilename: 'private-original',
        },
        photographerName: initial.photographerName,
      } satisfies GalleryImageWorkerProcessRequest), initial)
    } catch (error) {
      if (error instanceof GalleryImageWorkerClientError) {
        if (error.code === 'WORKER_UNAVAILABLE') throw new GalleryAdminPreviewSealedProcessorError('WORKER_UNAVAILABLE', error)
        const attemptId = error.workerStatus === undefined ? undefined : initial.session.claim.attemptId
        if (error.code === 'WORKER_REJECTED' || error.code === 'PROCESSING_DISABLED') {
          throw new GalleryAdminPreviewSealedProcessorError('WORKER_REJECTED', error, attemptId)
        }
        throw new GalleryAdminPreviewSealedProcessorError('PROCESSING_UNAVAILABLE', error, attemptId)
      }
      fail('PROCESSING_UNAVAILABLE')
    }

    const thumbnailBytes = processed.thumbnail.bytes.slice(0)
    const thumbnailSha256 = await sha256(thumbnailBytes)
    const validateRequestId = trustedRequestId(nextRequestId)
    if (validateRequestId === processRequestId) fail('DECODE_VALIDATION_FAILED')
    let decoded: GalleryValidatedImage
    try {
      decoded = snapshotValidationResult(await validateImage({
        requestId: validateRequestId,
        input: {
          bytes: thumbnailBytes.slice(0),
          declaredMimeType: 'image/webp',
          originalFilename: 'admin-preview-thumbnail.webp',
        },
      } satisfies GalleryImageWorkerValidateRequest), processed, thumbnailSha256)
    } catch {
      fail('DECODE_VALIDATION_FAILED')
    }

    const final = await authoritativeContext(readContext, photoId, true)
    if (!sameContext(initial, final)) fail('STATE_CHANGED')

    let evidence: GalleryAdminPreviewProcessingEvidence
    try {
      evidence = await createGalleryAdminPreviewProcessingEvidence({
        claim: final.session.claim,
        version: 2,
        revision: final.session.revision,
        processing: {
          source: processed.source,
          metadataStripped: processed.metadataStripped,
          thumbnail: {
            bytes: thumbnailBytes.slice(0),
            mimeType: processed.thumbnail.mimeType,
            width: processed.thumbnail.width,
            height: processed.thumbnail.height,
          },
        },
      })
    } catch {
      fail('DATA_INTEGRITY_FAILURE')
    }

    const capability = Object.freeze({ kind: 'SEALED_ADMIN_PREVIEW_PROCESSING_CAPABILITY' as const })
    records.set(capability, {
      record: Object.freeze({
        photoId,
        version: 2 as const,
        revision: 1 as const,
        attemptId: final.session.claim.attemptId,
        exactObjectKey: final.session.claim.exactObjectKey,
        originalObjectKey: final.session.source.originalObjectKey,
        originalSha256: final.session.source.originalSha256,
        photographerName: final.photographerName,
        thumbnailSha256,
        decoded: Object.freeze({
          decoder: 'cloudflare-images' as const,
          probeFormat: 'image/webp' as const,
          sha256: decoded.sha256,
        }),
        evidence,
        finalSession: final.session,
      }),
      thumbnailBytes: new Uint8Array(thumbnailBytes.slice(0)),
    })
    return capability
  }

  function verify(capability: unknown): capability is GalleryAdminPreviewSealedCapability {
    return typeof capability === 'object' && capability !== null && records.has(capability)
  }

  function read(capability: GalleryAdminPreviewSealedCapability): GalleryAdminPreviewSealedProcessingRecord {
    const stored = records.get(capability)
    if (!stored) throw new TypeError('Untrusted sealed processing capability.')
    return Object.freeze({
      ...stored.record,
      thumbnail: Object.freeze({
        bytes: stored.thumbnailBytes.slice().buffer,
        mimeType: 'image/webp' as const,
        width: stored.record.evidence.thumbnail.width,
        height: stored.record.evidence.thumbnail.height,
      }),
    })
  }

  function verifyFailureEvidence(value: unknown): value is GalleryAdminPreviewProcessorFailureEvidence {
    return typeof value === 'object' && value !== null && failureEvidenceRecords.has(value)
  }

  function readFailureEvidence(
    evidence: GalleryAdminPreviewProcessorFailureEvidence,
  ): GalleryAdminPreviewProcessorFailureEvidenceRecord {
    const record = failureEvidenceRecords.get(evidence)
    if (!record) throw new TypeError('Untrusted processor failure evidence.')
    return Object.freeze({ ...record })
  }

  return Object.freeze({ process, verify, read, verifyFailureEvidence, readFailureEvidence })
}

async function handleOriginalFailure(
  error: unknown,
  initial: ContextSnapshot,
  photoId: string,
  readContext: (photoId: string) => Promise<GetPendingPhotoProcessingContextResult>,
  verifyOriginalFailure: (value: unknown) => boolean,
  readOriginalFailure: (failure: GalleryAdminPreviewOriginalFailure) => GalleryAdminPreviewOriginalFailureRecord,
  evidenceRecords: WeakMap<object, GalleryAdminPreviewProcessorFailureEvidenceRecord>,
): Promise<never> {
  let verified = false
  try {
    verified = verifyOriginalFailure(error)
  } catch {
    fail('SOURCE_UNAVAILABLE')
  }
  if (verified !== true) fail('SOURCE_UNAVAILABLE')
  let failureRecord: GalleryAdminPreviewOriginalFailureRecord
  try {
    failureRecord = snapshotOriginalFailure(readOriginalFailure(error as GalleryAdminPreviewOriginalFailure))
  } catch {
    fail('SOURCE_UNAVAILABLE')
  }
  if (!trustedUnavailableFailure(failureRecord, initial.session)) fail('SOURCE_UNAVAILABLE')

  const final = await authoritativeContext(readContext, photoId, true)
  if (!sameContext(initial, final)) fail('STATE_CHANGED')

  const evidence = new GalleryAdminPreviewSealedProcessorError('SOURCE_UNAVAILABLE')
  Object.defineProperty(evidence, 'kind', {
    value: 'SEALED_ADMIN_PREVIEW_PROCESSOR_FAILURE_EVIDENCE',
    enumerable: true,
    configurable: false,
    writable: false,
  })
  Object.freeze(evidence)
  evidenceRecords.set(evidence, Object.freeze({
    photoId,
    version: 2 as const,
    revision: 1 as const,
    attemptId: final.session.claim.attemptId,
    exactObjectKey: final.session.claim.exactObjectKey,
    claimedSourceSha256: final.session.claim.claimedSourceSha256,
    expectedCreatedAt: final.session.claim.expectedCreatedAt,
    attemptCreatedAt: final.session.claim.updatedAt,
    readerFailureKind: failureRecord.failureKind,
    failureStage: 'ORIGINAL_READ' as const,
    classification: 'SOURCE_UNAVAILABLE' as const,
    r2PreviewEffect: 'NONE_CONFIRMED' as const,
  }))
  throw evidence
}

function snapshotOriginalFailure(value: unknown): GalleryAdminPreviewOriginalFailureRecord {
  const record = exactRecord(value, [
    'failureKind', 'sourceIdentityTrusted', 'photoId', 'originalObjectKey', 'originalSha256', 'originalMimeType',
  ])
  return Object.freeze({
    failureKind: record.failureKind,
    sourceIdentityTrusted: record.sourceIdentityTrusted,
    photoId: record.photoId,
    originalObjectKey: record.originalObjectKey,
    originalSha256: record.originalSha256,
    originalMimeType: record.originalMimeType,
  }) as GalleryAdminPreviewOriginalFailureRecord
}

function trustedUnavailableFailure(
  failure: GalleryAdminPreviewOriginalFailureRecord,
  session: GalleryAdminPreviewProcessingSession,
): failure is GalleryAdminPreviewOriginalFailureRecord & {
  failureKind: 'SOURCE_MISSING' | 'SOURCE_READ_UNAVAILABLE'
} {
  return (failure.failureKind === 'SOURCE_MISSING' || failure.failureKind === 'SOURCE_READ_UNAVAILABLE')
    && failure.sourceIdentityTrusted === true
    && failure.photoId === session.source.photoId
    && failure.originalObjectKey === session.source.originalObjectKey
    && failure.originalSha256 === session.source.originalSha256
    && failure.originalMimeType === session.source.originalMimeType
}

async function authoritativeContext(
  readContext: (photoId: string) => Promise<GetPendingPhotoProcessingContextResult>,
  photoId: string,
  finalRead: boolean,
): Promise<ContextSnapshot> {
  let result: GetPendingPhotoProcessingContextResult
  try {
    result = await readContext(photoId)
  } catch (error) {
    if (error instanceof GalleryAdminPreviewRepositoryError && error.kind === 'READ_UNAVAILABLE') {
      fail('READ_UNAVAILABLE')
    }
    if (error instanceof GalleryAdminPreviewRepositoryError && error.kind === 'DATA_INTEGRITY_FAILURE') {
      fail('DATA_INTEGRITY_FAILURE')
    }
    fail('READ_UNAVAILABLE')
  }
  try {
    const context = snapshotContextResult(result)
    if (context.kind === 'NOT_FOUND_OR_NOT_ELIGIBLE') fail(finalRead ? 'STATE_CHANGED' : 'NOT_ELIGIBLE')
    if (!isValidGalleryPhotographerName(context.photographerName)) throw new TypeError()
    return Object.freeze({
      photographerName: context.photographerName as string,
      session: createGalleryAdminPreviewProcessingSession(context.preview),
    })
  } catch (error) {
    if (error instanceof GalleryAdminPreviewSealedProcessorError) throw error
    fail('DATA_INTEGRITY_FAILURE')
  }
}

function snapshotContextResult(value: unknown): Record<string, unknown> {
  const root = allowedRecord(value, ['kind', 'photographerName', 'preview'])
  if (root.kind === 'NOT_FOUND_OR_NOT_ELIGIBLE') {
    if (Reflect.ownKeys(root).length !== 1) throw new TypeError()
    return root
  }
  if (root.kind !== 'FOUND' || Reflect.ownKeys(root).length !== 3
    || !Object.prototype.hasOwnProperty.call(root, 'photographerName')
    || !Object.prototype.hasOwnProperty.call(root, 'preview')) throw new TypeError()
  return root
}

function allowedRecord(value: unknown, allowedFields: readonly string[]): Record<string, unknown> {
  try {
    if (typeof value !== 'object' || value === null) throw new TypeError()
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError()
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const keys = Reflect.ownKeys(descriptors)
    if (!keys.includes('kind') || keys.some((key) => typeof key !== 'string' || !allowedFields.includes(key))) {
      throw new TypeError()
    }
    const snapshot: Record<string, unknown> = {}
    for (const key of keys) {
      const descriptor = descriptors[key as string]
      if (!descriptor || descriptor.enumerable !== true || !('value' in descriptor)) throw new TypeError()
      snapshot[key as string] = descriptor.value
    }
    return snapshot
  } catch {
    throw new TypeError('Malformed sealed processor dependency result.')
  }
}

function snapshotOriginal(
  value: unknown,
  session: GalleryAdminPreviewProcessingSession,
): GalleryAdminPreviewOriginalReadResult {
  const original = exactRecord(value, ['kind', 'source', 'bytes'])
  const source = exactRecord(original.source, [
    'photoId', 'photoStatus', 'originalObjectKey', 'originalSha256', 'originalMimeType',
  ])
  if (original.kind !== 'VALIDATED_PRIVATE_ORIGINAL' || !sameSource(source, session.source)) throw new TypeError()
  return Object.freeze({
    kind: 'VALIDATED_PRIVATE_ORIGINAL' as const,
    source: session.source,
    bytes: copyArrayBuffer(original.bytes),
  })
}

function snapshotProcessingResult(value: unknown, context: ContextSnapshot): ProcessSnapshot {
  const root = exactRecord(value, ['source', 'metadataStripped', 'watermarkText', 'display', 'thumbnail'])
  const source = exactRecord(root.source, ['detectedMimeType', 'width', 'height', 'orientation', 'isAnimated', 'sha256'])
  const display = exactRecord(root.display, ['bytes', 'mimeType', 'width', 'height'])
  const thumbnail = exactRecord(root.thumbnail, ['bytes', 'mimeType', 'width', 'height'])
  if (root.metadataStripped !== true || root.watermarkText !== formatGalleryWatermark(context.photographerName)
    || source.detectedMimeType !== context.session.source.originalMimeType
    || source.sha256 !== context.session.source.originalSha256 || source.isAnimated !== false
    || !positiveInteger(source.width) || !positiveInteger(source.height) || !orientation(source.orientation)
    || !processedImage(display, 1_920) || !processedImage(thumbnail, 480)) throw new TypeError()
  copyArrayBuffer(display.bytes)
  return Object.freeze({
    source: Object.freeze({
      detectedMimeType: source.detectedMimeType,
      width: source.width,
      height: source.height,
      orientation: source.orientation,
      isAnimated: false as const,
      sha256: source.sha256,
    }) as GalleryValidatedImage,
    metadataStripped: true as const,
    watermarkText: root.watermarkText as string,
    thumbnail: Object.freeze({
      bytes: copyArrayBuffer(thumbnail.bytes),
      mimeType: 'image/webp' as const,
      width: thumbnail.width as number,
      height: thumbnail.height as number,
    }),
  })
}

function snapshotValidationResult(
  value: unknown,
  processed: ProcessSnapshot,
  thumbnailSha256: string,
): GalleryValidatedImage {
  const decoded = exactRecord(value, ['detectedMimeType', 'width', 'height', 'orientation', 'isAnimated', 'sha256'])
  if (decoded.detectedMimeType !== 'image/webp' || decoded.width !== processed.thumbnail.width
    || decoded.height !== processed.thumbnail.height || decoded.orientation !== 1
    || decoded.isAnimated !== false || decoded.sha256 !== thumbnailSha256) throw new TypeError()
  return Object.freeze({ ...decoded }) as unknown as GalleryValidatedImage
}

function sameContext(left: ContextSnapshot, right: ContextSnapshot): boolean {
  return left.photographerName === right.photographerName
    && left.session.revision === right.session.revision
    && sameSource(left.session.source, right.session.source)
    && left.session.claim.photoId === right.session.claim.photoId
    && left.session.claim.expectedCreatedAt === right.session.claim.expectedCreatedAt
    && left.session.claim.attemptId === right.session.claim.attemptId
    && left.session.claim.exactObjectKey === right.session.claim.exactObjectKey
    && left.session.claim.claimedSourceSha256 === right.session.claim.claimedSourceSha256
    && left.session.claim.updatedAt === right.session.claim.updatedAt
}

function sameSource(left: object, right: object): boolean {
  const leftValue = left as Record<string, unknown>
  const rightValue = right as Record<string, unknown>
  return leftValue.photoId === rightValue.photoId && leftValue.photoStatus === rightValue.photoStatus
    && leftValue.originalObjectKey === rightValue.originalObjectKey
    && leftValue.originalSha256 === rightValue.originalSha256
    && leftValue.originalMimeType === rightValue.originalMimeType
}

function processedImage(value: Record<string, unknown>, maximumLongestEdge: number): boolean {
  return value.mimeType === 'image/webp' && positiveInteger(value.width) && positiveInteger(value.height)
    && Math.max(value.width as number, value.height as number) <= maximumLongestEdge
    && isArrayBuffer(value.bytes)
}

function trustedRequestId(nextRequestId: () => string): string {
  let value: unknown
  try {
    value = nextRequestId()
  } catch {
    fail('DATA_INTEGRITY_FAILURE')
  }
  if (typeof value !== 'string' || !REQUEST_ID.test(value)) fail('DATA_INTEGRITY_FAILURE')
  return value
}

async function sha256(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return [...digest].map((value) => value.toString(16).padStart(2, '0')).join('')
}

function bindMethod<T extends object, K extends keyof T>(target: T, key: K): T[K] extends (...args: infer A) => infer R
  ? (...args: A) => R : never {
  if (!target) throw new TypeError('A trusted sealed processor dependency is required.')
  const method = target[key]
  if (typeof method !== 'function') throw new TypeError('A trusted sealed processor dependency is required.')
  const bound = Function.prototype.bind.call(method, target)
  if (typeof bound !== 'function') throw new TypeError('A trusted sealed processor dependency is required.')
  return bound as never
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
    throw new TypeError('Malformed sealed processor dependency result.')
  }
}

function copyArrayBuffer(value: unknown): ArrayBuffer {
  if (!isArrayBuffer(value)) throw new TypeError('Malformed binary data.')
  return value.slice(0)
}

function isArrayBuffer(value: unknown): value is ArrayBuffer {
  try {
    return value instanceof ArrayBuffer && Object.getPrototypeOf(value) === ArrayBuffer.prototype
  } catch {
    return false
  }
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0
}

function orientation(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 8
}

function fail(code: GalleryAdminPreviewSealedProcessorErrorCode): never {
  throw new GalleryAdminPreviewSealedProcessorError(code)
}
