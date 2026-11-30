import type {
  GalleryAdminPreviewPublicationCapability,
  GalleryAdminPreviewSealedPublisher,
} from './galleryAdminPreviewSealedPublisher.ts'
import type {
  GalleryAdminPreviewReadyMutationRepository,
  GalleryAdminPreviewReadyResult,
} from './galleryAdminPreviewReadyMutationRepository.ts'

export interface GalleryAdminPreviewReadyServiceDependencies {
  readonly publisher: Pick<GalleryAdminPreviewSealedPublisher, 'verify' | 'read'>
  readonly readyRepository: GalleryAdminPreviewReadyMutationRepository
}

export interface GalleryAdminPreviewReadyService {
  ready(capability: GalleryAdminPreviewPublicationCapability): Promise<GalleryAdminPreviewReadyResult>
}

export function createGalleryAdminPreviewReadyService(
  dependencies: Readonly<GalleryAdminPreviewReadyServiceDependencies>,
): GalleryAdminPreviewReadyService {
  const snapshot = exactDependencies(dependencies)
  const publisherVerify = snapshot.publisher.verify.bind(snapshot.publisher)
  const publisherRead = snapshot.publisher.read.bind(snapshot.publisher)
  const repositoryComplete = snapshot.readyRepository.complete.bind(snapshot.readyRepository)
  const operations = new WeakMap<object, Promise<GalleryAdminPreviewReadyResult>>()

  function ready(
    capability: GalleryAdminPreviewPublicationCapability,
  ): Promise<GalleryAdminPreviewReadyResult> {
    try {
      if (!publisherVerify(capability) || capability === null || typeof capability !== 'object') {
        return Promise.resolve(notStarted())
      }
      const existing = operations.get(capability)
      if (existing) return existing
      const operation = completeOnce(capability)
      operations.set(capability, operation)
      return operation
    } catch {
      return Promise.resolve(notStarted())
    }
  }

  async function completeOnce(
    capability: GalleryAdminPreviewPublicationCapability,
  ): Promise<GalleryAdminPreviewReadyResult> {
    let publication
    try {
      publication = publisherRead(capability)
    } catch {
      return notStarted()
    }
    try {
      return snapshotResult(await repositoryComplete(publication)) ?? integrityFailure()
    } catch {
      return unknownOutcome()
    }
  }

  return Object.freeze({ ready })
}

function exactDependencies(
  value: unknown,
): GalleryAdminPreviewReadyServiceDependencies {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError()
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const keys = Reflect.ownKeys(descriptors)
    if (keys.length !== 2 || keys.some((key) => typeof key !== 'string')
      || !keys.includes('publisher') || !keys.includes('readyRepository')) throw new TypeError()
    const publisher = dataValue(descriptors.publisher)
    const readyRepository = dataValue(descriptors.readyRepository)
    if (publisher === null || typeof publisher !== 'object'
      || readyRepository === null || typeof readyRepository !== 'object'
      || typeof (publisher as GalleryAdminPreviewSealedPublisher).verify !== 'function'
      || typeof (publisher as GalleryAdminPreviewSealedPublisher).read !== 'function'
      || typeof (readyRepository as GalleryAdminPreviewReadyMutationRepository).complete !== 'function') throw new TypeError()
    return { publisher, readyRepository } as GalleryAdminPreviewReadyServiceDependencies
  } catch {
    throw new TypeError('Trusted READY service dependencies are required.')
  }
}

function dataValue(descriptor: PropertyDescriptor | undefined): unknown {
  if (!descriptor || descriptor.enumerable !== true || !('value' in descriptor)) throw new TypeError()
  return descriptor.value
}

function snapshotResult(value: unknown): GalleryAdminPreviewReadyResult | null {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const keys = Reflect.ownKeys(descriptors)
    const expected = ['outcome', 'readyConfirmed', 'safeRetry', 'cleanupAllowed']
    if (keys.length !== expected.length || keys.some((key) => typeof key !== 'string')
      || expected.some((key) => !keys.includes(key))) return null
    const fields = Object.fromEntries(expected.map((key) => [key, dataValue(descriptors[key])]))
    if (!['NOT_STARTED', 'READY_CONFIRMED', 'STATE_CHANGED', 'D1_OUTCOME_UNKNOWN',
      'DATA_INTEGRITY_FAILURE'].includes(String(fields.outcome))
      || fields.readyConfirmed !== (fields.outcome === 'READY_CONFIRMED')
      || fields.safeRetry !== 'FORBIDDEN' || fields.cleanupAllowed !== false) return null
    return Object.freeze(fields) as unknown as GalleryAdminPreviewReadyResult
  } catch {
    return null
  }
}

function fixedResult(
  outcome: GalleryAdminPreviewReadyResult['outcome'],
): GalleryAdminPreviewReadyResult {
  return Object.freeze({
    outcome,
    readyConfirmed: false,
    safeRetry: 'FORBIDDEN' as const,
    cleanupAllowed: false as const,
  })
}

function notStarted(): GalleryAdminPreviewReadyResult {
  return fixedResult('NOT_STARTED')
}

function unknownOutcome(): GalleryAdminPreviewReadyResult {
  return fixedResult('D1_OUTCOME_UNKNOWN')
}

function integrityFailure(): GalleryAdminPreviewReadyResult {
  return fixedResult('DATA_INTEGRITY_FAILURE')
}
