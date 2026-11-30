import {
  buildGalleryAdminPreviewObjectKey,
  isCanonicalGalleryAdminPreviewAttemptId,
  isCanonicalGalleryPhotoId,
} from './galleryAdminPreviewModel.ts'
import { isValidGalleryPhotographerName } from '../../../gallery-image-worker/src/protocol.ts'
import type {
  GalleryAdminPreviewSealedCapability,
  GalleryAdminPreviewSealedProcessor,
} from './galleryAdminPreviewSealedProcessor.ts'

const SHA256 = /^[0-9a-f]{64}$/u

export type GalleryAdminPreviewPublicationOutcome =
  | 'NOT_STARTED'
  | 'PUT_CONFIRMED'
  | 'PUT_REJECTED_BEFORE_WRITE'
  | 'PUT_OUTCOME_UNKNOWN'

export type GalleryAdminPreviewPublicationConfirmationPath =
  | 'PUT_RESPONSE_AND_EXACT_READBACK'
  | 'EXISTING_OBJECT_EXACT_READBACK'
  | 'AMBIGUOUS_PUT_EXACT_READBACK'

export class GalleryAdminPreviewSealedPublisherError extends Error {
  readonly outcome: Exclude<GalleryAdminPreviewPublicationOutcome, 'PUT_CONFIRMED'>

  constructor(outcome: Exclude<GalleryAdminPreviewPublicationOutcome, 'PUT_CONFIRMED'>) {
    super('Gallery admin preview sealed publication failed.')
    this.name = 'GalleryAdminPreviewSealedPublisherError'
    this.outcome = outcome
  }
}

export interface GalleryAdminPreviewPublicationCapability {
  readonly kind: 'SEALED_ADMIN_PREVIEW_PUBLICATION_CAPABILITY'
}

export interface GalleryAdminPreviewPublicationRecord {
  readonly outcome: 'PUT_CONFIRMED'
  readonly confirmationPath: GalleryAdminPreviewPublicationConfirmationPath
  readonly effectConfirmed: true
  readonly photoId: string
  readonly version: 2
  readonly revision: 1
  readonly attemptId: string
  readonly exactObjectKey: string
  readonly photographerName: string
  readonly thumbnailSha256: string
  readonly thumbnail: Readonly<{
    readonly bytes: ArrayBuffer
    readonly byteLength: number
    readonly mimeType: 'image/webp'
    readonly width: number
    readonly height: number
  }>
  readonly finalSession: Readonly<{
    readonly revision: 1
    readonly source: Readonly<{
      readonly photoId: string
      readonly photoStatus: 'pending'
      readonly originalObjectKey: string
      readonly originalSha256: string
      readonly originalMimeType: 'image/jpeg' | 'image/png' | 'image/webp'
    }>
    readonly claim: Readonly<{
      readonly photoId: string
      readonly expectedCreatedAt: string
      readonly attemptId: string
      readonly exactObjectKey: string
      readonly claimedSourceSha256: string
      readonly updatedAt: string
    }>
  }>
}

export interface GalleryAdminPreviewSealedPublisherDependencies {
  readonly processor: Pick<GalleryAdminPreviewSealedProcessor, 'verify' | 'read'>
  readonly previewBucket: Pick<R2Bucket, 'put' | 'get'>
}

export interface GalleryAdminPreviewSealedPublisher {
  publish(capability: GalleryAdminPreviewSealedCapability): Promise<GalleryAdminPreviewPublicationCapability>
  verify(capability: unknown): capability is GalleryAdminPreviewPublicationCapability
  read(capability: GalleryAdminPreviewPublicationCapability): GalleryAdminPreviewPublicationRecord
}

interface PublicationSnapshot {
  photoId: string
  version: 2
  revision: 1
  attemptId: string
  exactObjectKey: string
  photographerName: string
  thumbnailSha256: string
  thumbnailBytes: Uint8Array
  thumbnailWidth: number
  thumbnailHeight: number
  finalSession: GalleryAdminPreviewPublicationRecord['finalSession']
}

interface StoredPublication {
  record: Omit<GalleryAdminPreviewPublicationRecord, 'thumbnail'>
  thumbnailBytes: Uint8Array
  thumbnailWidth: number
  thumbnailHeight: number
}

type PutObservation = 'CONFIRMED_RESPONSE' | 'CONDITIONAL_REJECTED' | 'AMBIGUOUS'
type ReadBackObservation = 'EXACT' | 'ABSENT' | 'MISMATCH' | 'UNAVAILABLE'

export function createGalleryAdminPreviewSealedPublisher(
  dependencies: Readonly<GalleryAdminPreviewSealedPublisherDependencies>,
): GalleryAdminPreviewSealedPublisher {
  const processorVerify = bindMethod(dependencies.processor, 'verify')
  const processorRead = bindMethod(dependencies.processor, 'read')
  const bucketPut = bindMethod(dependencies.previewBucket, 'put')
  const bucketGet = bindMethod(dependencies.previewBucket, 'get')
  const operations = new WeakMap<object, Promise<GalleryAdminPreviewPublicationCapability>>()
  const publications = new WeakMap<object, StoredPublication>()

  function publish(
    capability: GalleryAdminPreviewSealedCapability,
  ): Promise<GalleryAdminPreviewPublicationCapability> {
    if (!processorVerify(capability)) return Promise.reject(failure('NOT_STARTED'))
    const identity = capability as object
    const existing = operations.get(identity)
    if (existing) return existing
    const operation = publishOnce(capability)
    operations.set(identity, operation)
    return operation
  }

  async function publishOnce(
    capability: GalleryAdminPreviewSealedCapability,
  ): Promise<GalleryAdminPreviewPublicationCapability> {
    let snapshot: PublicationSnapshot
    try {
      snapshot = await snapshotPublication(processorRead(capability))
    } catch {
      throw failure('NOT_STARTED')
    }

    let observation: PutObservation
    try {
      const putResult = await bucketPut(snapshot.exactObjectKey, snapshot.thumbnailBytes.slice(), {
        onlyIf: { etagDoesNotMatch: '*' },
        httpMetadata: { contentType: 'image/webp' },
      })
      if (putResult === null) {
        observation = 'CONDITIONAL_REJECTED'
      } else {
        observation = validPutResult(putResult, snapshot) ? 'CONFIRMED_RESPONSE' : 'AMBIGUOUS'
      }
    } catch {
      observation = 'AMBIGUOUS'
    }

    const readBack = await readBackExact(bucketGet, snapshot)
    if (readBack !== 'EXACT') {
      throw failure(observation === 'CONDITIONAL_REJECTED' && readBack !== 'UNAVAILABLE'
        ? 'PUT_REJECTED_BEFORE_WRITE'
        : 'PUT_OUTCOME_UNKNOWN')
    }

    const confirmationPath: GalleryAdminPreviewPublicationConfirmationPath = observation === 'CONFIRMED_RESPONSE'
      ? 'PUT_RESPONSE_AND_EXACT_READBACK'
      : observation === 'CONDITIONAL_REJECTED'
        ? 'EXISTING_OBJECT_EXACT_READBACK'
        : 'AMBIGUOUS_PUT_EXACT_READBACK'
    const publicationCapability = Object.freeze({ kind: 'SEALED_ADMIN_PREVIEW_PUBLICATION_CAPABILITY' as const })
    publications.set(publicationCapability, {
      record: Object.freeze({
        outcome: 'PUT_CONFIRMED' as const,
        confirmationPath,
        effectConfirmed: true as const,
        photoId: snapshot.photoId,
        version: snapshot.version,
        revision: snapshot.revision,
        attemptId: snapshot.attemptId,
        exactObjectKey: snapshot.exactObjectKey,
        photographerName: snapshot.photographerName,
        thumbnailSha256: snapshot.thumbnailSha256,
        finalSession: snapshot.finalSession,
      }),
      thumbnailBytes: snapshot.thumbnailBytes.slice(),
      thumbnailWidth: snapshot.thumbnailWidth,
      thumbnailHeight: snapshot.thumbnailHeight,
    })
    return publicationCapability
  }

  function verify(capability: unknown): capability is GalleryAdminPreviewPublicationCapability {
    return typeof capability === 'object' && capability !== null && publications.has(capability)
  }

  function read(capability: GalleryAdminPreviewPublicationCapability): GalleryAdminPreviewPublicationRecord {
    const stored = publications.get(capability)
    if (!stored) throw new TypeError('Untrusted sealed publication capability.')
    return Object.freeze({
      ...stored.record,
      thumbnail: Object.freeze({
        bytes: stored.thumbnailBytes.slice().buffer,
        byteLength: stored.thumbnailBytes.byteLength,
        mimeType: 'image/webp' as const,
        width: stored.thumbnailWidth,
        height: stored.thumbnailHeight,
      }),
    })
  }

  return Object.freeze({ publish, verify, read })
}

async function snapshotPublication(value: unknown): Promise<PublicationSnapshot> {
  const record = exactRecord(value, [
    'photoId', 'version', 'revision', 'attemptId', 'exactObjectKey', 'originalObjectKey',
    'originalSha256', 'photographerName', 'thumbnailSha256', 'thumbnail', 'decoded', 'evidence', 'finalSession',
  ])
  const thumbnail = exactRecord(record.thumbnail, ['bytes', 'mimeType', 'width', 'height'])
  const decoded = exactRecord(record.decoded, ['decoder', 'probeFormat', 'sha256'])
  const finalSession = snapshotFinalSession(record.finalSession)
  if (!isCanonicalGalleryPhotoId(record.photoId) || record.version !== 2 || record.revision !== 1
    || !isCanonicalGalleryAdminPreviewAttemptId(record.attemptId)
    || record.exactObjectKey !== buildGalleryAdminPreviewObjectKey(record.photoId as string, 2, record.attemptId as string)
    || record.exactObjectKey === record.originalObjectKey || !SHA256.test(stringValue(record.thumbnailSha256))
    || thumbnail.mimeType !== 'image/webp' || !positiveInteger(thumbnail.width) || !positiveInteger(thumbnail.height)
    || Math.max(thumbnail.width as number, thumbnail.height as number) > 480
    || !isValidGalleryPhotographerName(record.photographerName)
    || decoded.decoder !== 'cloudflare-images' || decoded.probeFormat !== 'image/webp'
    || decoded.sha256 !== record.thumbnailSha256
    || finalSession.claim.photoId !== record.photoId || finalSession.claim.attemptId !== record.attemptId
    || finalSession.claim.exactObjectKey !== record.exactObjectKey || finalSession.revision !== record.revision) {
    throw new TypeError()
  }
  const thumbnailBytes = copyBytes(thumbnail.bytes)
  if (thumbnailBytes.byteLength < 1 || await sha256(thumbnailBytes) !== record.thumbnailSha256) throw new TypeError()
  return Object.freeze({
    photoId: record.photoId as string,
    version: 2 as const,
    revision: 1 as const,
    attemptId: record.attemptId as string,
    exactObjectKey: record.exactObjectKey as string,
    photographerName: record.photographerName,
    thumbnailSha256: record.thumbnailSha256 as string,
    thumbnailBytes,
    thumbnailWidth: thumbnail.width as number,
    thumbnailHeight: thumbnail.height as number,
    finalSession,
  })
}

function snapshotFinalSession(value: unknown): GalleryAdminPreviewPublicationRecord['finalSession'] {
  const session = exactRecord(value, ['kind', 'source', 'revision', 'claim'])
  const source = exactRecord(session.source, [
    'photoId', 'photoStatus', 'originalObjectKey', 'originalSha256', 'originalMimeType',
  ])
  const claim = exactRecord(session.claim, [
    'photoId', 'expectedCreatedAt', 'attemptId', 'exactObjectKey', 'claimedSourceSha256', 'updatedAt',
  ])
  if (session.kind !== 'PROCESSING_SESSION_SNAPSHOT' || session.revision !== 1
    || !isCanonicalGalleryPhotoId(source.photoId) || source.photoStatus !== 'pending'
    || typeof source.originalObjectKey !== 'string' || !SHA256.test(stringValue(source.originalSha256))
    || !['image/jpeg', 'image/png', 'image/webp'].includes(stringValue(source.originalMimeType))
    || claim.photoId !== source.photoId || !isCanonicalGalleryAdminPreviewAttemptId(claim.attemptId)
    || claim.exactObjectKey !== buildGalleryAdminPreviewObjectKey(claim.photoId as string, 2, claim.attemptId as string)
    || claim.claimedSourceSha256 !== source.originalSha256
    || typeof claim.expectedCreatedAt !== 'string' || typeof claim.updatedAt !== 'string') throw new TypeError()
  return Object.freeze({
    revision: 1 as const,
    source: Object.freeze({
      photoId: source.photoId as string,
      photoStatus: 'pending' as const,
      originalObjectKey: source.originalObjectKey as string,
      originalSha256: source.originalSha256 as string,
      originalMimeType: source.originalMimeType as 'image/jpeg' | 'image/png' | 'image/webp',
    }),
    claim: Object.freeze({
      photoId: claim.photoId as string,
      expectedCreatedAt: claim.expectedCreatedAt,
      attemptId: claim.attemptId as string,
      exactObjectKey: claim.exactObjectKey as string,
      claimedSourceSha256: claim.claimedSourceSha256 as string,
      updatedAt: claim.updatedAt,
    }),
  })
}

function validPutResult(value: unknown, snapshot: PublicationSnapshot): boolean {
  try {
    if (typeof value !== 'object' || value === null) return false
    return Reflect.get(value, 'key') === snapshot.exactObjectKey
      && Reflect.get(value, 'size') === snapshot.thumbnailBytes.byteLength
  } catch {
    return false
  }
}

async function readBackExact(
  bucketGet: (key: string) => Promise<R2ObjectBody | null>,
  snapshot: PublicationSnapshot,
): Promise<ReadBackObservation> {
  try {
    const object = await bucketGet(snapshot.exactObjectKey)
    if (object === null) return 'ABSENT'
    if (ownDataProperty(object, 'key') !== snapshot.exactObjectKey
      || object.size !== snapshot.thumbnailBytes.byteLength
      || object.httpMetadata?.contentType !== 'image/webp') return 'MISMATCH'
    const returned = await object.arrayBuffer()
    const bytes = copyBytes(returned)
    return bytes.byteLength === snapshot.thumbnailBytes.byteLength
      && await sha256(bytes) === snapshot.thumbnailSha256
      ? 'EXACT'
      : 'MISMATCH'
  } catch {
    return 'UNAVAILABLE'
  }
}

function ownDataProperty(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  return descriptor && 'value' in descriptor ? descriptor.value : undefined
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
    throw new TypeError('Malformed sealed publication input.')
  }
}

function copyBytes(value: unknown): Uint8Array {
  try {
    if (!(value instanceof ArrayBuffer) || Object.getPrototypeOf(value) !== ArrayBuffer.prototype) throw new TypeError()
    return new Uint8Array(value.slice(0))
  } catch {
    throw new TypeError('Malformed sealed publication bytes.')
  }
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const copy = bytes.slice().buffer
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', copy))
  return [...digest].map((value) => value.toString(16).padStart(2, '0')).join('')
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function bindMethod<T extends object, K extends keyof T>(target: T, key: K): T[K] extends (...args: infer A) => infer R
  ? (...args: A) => R : never {
  if (!target) throw new TypeError('A trusted sealed publisher dependency is required.')
  const method = target[key]
  if (typeof method !== 'function') throw new TypeError('A trusted sealed publisher dependency is required.')
  return method.bind(target) as never
}

function failure(
  outcome: Exclude<GalleryAdminPreviewPublicationOutcome, 'PUT_CONFIRMED'>,
): GalleryAdminPreviewSealedPublisherError {
  return new GalleryAdminPreviewSealedPublisherError(outcome)
}
