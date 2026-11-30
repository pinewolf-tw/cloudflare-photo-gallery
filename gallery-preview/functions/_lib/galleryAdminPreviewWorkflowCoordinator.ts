import type { GalleryAdminPreviewClaimService } from './galleryAdminPreviewClaimService.ts'
import type { GalleryAdminPreviewInitializeService } from './galleryAdminPreviewInitializeService.ts'
import {
  GalleryAdminPreviewRepositoryError,
  type GalleryAdminPreviewReader,
} from './galleryAdminPreviewRepository.ts'
import {
  GalleryAdminPreviewSealedProcessorError,
  type GalleryAdminPreviewSealedProcessor,
} from './galleryAdminPreviewSealedProcessor.ts'
import {
  GalleryAdminPreviewSealedPublisherError,
  type GalleryAdminPreviewSealedPublisher,
} from './galleryAdminPreviewSealedPublisher.ts'
import type { GalleryAdminPreviewReadyService } from './galleryAdminPreviewReadyService.ts'
import {
  isCanonicalGalleryPhotoId,
  parseGalleryAdminPreviewMetadataRow,
} from './galleryAdminPreviewModel.ts'
import type {
  GalleryAdminPreviewGenerateDiagnosticCategory,
  GalleryAdminPreviewGenerateDiagnosticReporter,
} from './galleryAdminPreviewGenerationDiagnostics.ts'

export type GalleryAdminPreviewWorkflowOutcome =
  | 'READY_CONFIRMED'
  | 'INITIALIZE_NOT_CONFIRMED'
  | 'CLAIM_NOT_CONFIRMED'
  | 'PREVIEW_PROCESSING'
  | 'STATE_CHANGED'
  | 'OUTCOME_UNKNOWN'
  | 'DATA_INTEGRITY_FAILURE'

export interface GalleryAdminPreviewWorkflowResult {
  readonly outcome: GalleryAdminPreviewWorkflowOutcome
  readonly safeRetry: 'FORBIDDEN'
  readonly cleanupAllowed: false
}

export interface GalleryAdminPreviewWorkflowCoordinatorDependencies {
  readonly pendingReader: Pick<GalleryAdminPreviewReader, 'getPendingPhotoForPreview'>
  readonly initializeService: Pick<GalleryAdminPreviewInitializeService, 'initialize'>
  readonly claimService: Pick<GalleryAdminPreviewClaimService, 'claim'>
  readonly processor: Pick<GalleryAdminPreviewSealedProcessor, 'process'>
  readonly publisher: Pick<GalleryAdminPreviewSealedPublisher, 'publish'>
  readonly readyService: Pick<GalleryAdminPreviewReadyService, 'ready'>
  readonly reportDiagnostic?: GalleryAdminPreviewGenerateDiagnosticReporter
}

export interface GalleryAdminPreviewWorkflowCoordinator {
  run(photoId: string): Promise<GalleryAdminPreviewWorkflowResult>
}

export function createGalleryAdminPreviewWorkflowCoordinator(
  dependencies: Readonly<GalleryAdminPreviewWorkflowCoordinatorDependencies>,
): GalleryAdminPreviewWorkflowCoordinator {
  const snapshot = snapshotDependencies(dependencies)
  const getPendingPhotoForPreview = snapshot.pendingReader.getPendingPhotoForPreview
    .bind(snapshot.pendingReader)
  const initialize = snapshot.initializeService.initialize.bind(snapshot.initializeService)
  const claim = snapshot.claimService.claim.bind(snapshot.claimService)
  const process = snapshot.processor.process.bind(snapshot.processor)
  const publish = snapshot.publisher.publish.bind(snapshot.publisher)
  const ready = snapshot.readyService.ready.bind(snapshot.readyService)
  const reportDiagnostic = snapshot.reportDiagnostic

  async function run(photoId: string): Promise<GalleryAdminPreviewWorkflowResult> {
    if (!isCanonicalGalleryPhotoId(photoId)) return result('DATA_INTEGRITY_FAILURE')

    let pendingResult: unknown
    try {
      pendingResult = await getPendingPhotoForPreview(photoId)
    } catch (cause) {
      safeReport(reportDiagnostic, 'PENDING_READ_FAILURE')
      return result(classifyReadFailure(cause))
    }
    const pendingDecision = classifyPendingResult(pendingResult, photoId)
    if (pendingDecision === 'DATA_INTEGRITY_FAILURE') {
      safeReport(reportDiagnostic, 'PENDING_INTEGRITY_FAILURE')
    }
    if (pendingDecision === 'INITIALIZE') {
      let initializeResult: unknown
      try {
        initializeResult = await initialize(photoId)
      } catch {
        safeReport(reportDiagnostic, 'INITIALIZATION_SERVICE_EXCEPTION')
        return result('OUTCOME_UNKNOWN')
      }
      const initializeOutcome = classifyInitializeResult(initializeResult)
      const initializeDiagnostic = classifyInitializeDiagnostic(initializeResult, initializeOutcome)
      if (initializeDiagnostic) safeReport(reportDiagnostic, initializeDiagnostic)
      if (initializeOutcome !== 'CONTINUE') return result(initializeOutcome)
    } else if (pendingDecision !== 'CLAIM') {
      return result(pendingDecision)
    }

    let claimResult: unknown
    try {
      claimResult = await claim(photoId)
    } catch {
      return result('OUTCOME_UNKNOWN')
    }
    const claimOutcome = classifyClaimResult(claimResult)
    if (claimOutcome !== 'CONTINUE') return result(claimOutcome)

    let processingCapability: unknown
    try {
      processingCapability = await process(photoId)
    } catch (cause) {
      reportProcessorFailure(reportDiagnostic, cause)
      return result(classifyProcessorFailure(cause))
    }
    if (processingCapability === null || typeof processingCapability !== 'object') {
      return result('DATA_INTEGRITY_FAILURE')
    }

    let publicationCapability: unknown
    try {
      publicationCapability = await publish(processingCapability as never)
    } catch (cause) {
      safeReport(reportDiagnostic, 'PREVIEW_PUBLICATION_NOT_CONFIRMED')
      return result(classifyPublisherFailure(cause))
    }
    if (publicationCapability === null || typeof publicationCapability !== 'object') {
      return result('DATA_INTEGRITY_FAILURE')
    }

    let readyResult: unknown
    try {
      readyResult = await ready(publicationCapability as never)
    } catch {
      safeReport(reportDiagnostic, 'PREVIEW_READY_NOT_CONFIRMED')
      return result('OUTCOME_UNKNOWN')
    }
    const outcome = classifyReadyResult(readyResult)
    if (outcome !== 'READY_CONFIRMED') safeReport(reportDiagnostic, 'PREVIEW_READY_NOT_CONFIRMED')
    return result(outcome)
  }

  return Object.freeze({ run })
}

function snapshotDependencies(value: unknown): GalleryAdminPreviewWorkflowCoordinatorDependencies {
  try {
    const baseKeys = [
      'pendingReader', 'initializeService', 'claimService', 'processor', 'publisher', 'readyService',
    ]
    const hasReporter = value !== null && typeof value === 'object'
      && Reflect.ownKeys(value).includes('reportDiagnostic')
    const record = exactRecord(value, hasReporter ? [...baseKeys, 'reportDiagnostic'] : baseKeys)
    if (!hasMethod(record.pendingReader, 'getPendingPhotoForPreview')
      || !hasMethod(record.initializeService, 'initialize')
      || !hasMethod(record.claimService, 'claim') || !hasMethod(record.processor, 'process')
      || !hasMethod(record.publisher, 'publish') || !hasMethod(record.readyService, 'ready')) throw new TypeError()
    const reportDiagnostic = record.reportDiagnostic
    if (reportDiagnostic !== undefined && typeof reportDiagnostic !== 'function') throw new TypeError()
    return Object.freeze({ ...record, reportDiagnostic }) as unknown as GalleryAdminPreviewWorkflowCoordinatorDependencies
  } catch {
    throw new TypeError('Trusted Gallery Admin Preview workflow dependencies are required.')
  }
}

function classifyPendingResult(
  value: unknown,
  photoId: string,
): 'INITIALIZE' | 'CLAIM' | 'PREVIEW_PROCESSING' | 'STATE_CHANGED' | 'DATA_INTEGRITY_FAILURE' {
  try {
    const resultRecord = snapshotPendingResult(value)
    if (resultRecord.kind === 'NOT_FOUND_OR_NOT_ELIGIBLE') return 'STATE_CHANGED'
    if (resultRecord.kind !== 'FOUND') return 'DATA_INTEGRITY_FAILURE'
    const source = exactRecord(resultRecord.source, [
      'photoId', 'photoStatus', 'originalObjectKey', 'originalSha256', 'originalMimeType',
    ])
    if (source.photoId !== photoId || source.photoStatus !== 'pending'
      || typeof source.originalObjectKey !== 'string' || source.originalObjectKey.length === 0
      || typeof source.originalSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(source.originalSha256)
      || !['image/jpeg', 'image/png', 'image/webp'].includes(String(source.originalMimeType))) {
      return 'DATA_INTEGRITY_FAILURE'
    }
    if (resultRecord.current === null) return 'INITIALIZE'
    const current = exactRecord(resultRecord.current, ['revision', 'preview', 'history'])
    const preview = parseGalleryAdminPreviewMetadataRow(current.preview)
    if (preview.photoId === photoId && preview.photoStatus === 'pending' && preview.status === 'PROCESSING') {
      return 'PREVIEW_PROCESSING'
    }
    return current.revision === 0 && current.history === null
      && preview.photoId === photoId && preview.photoStatus === 'pending'
      && preview.status === 'PENDING' && preview.version === 1
      ? 'CLAIM'
      : 'STATE_CHANGED'
  } catch {
    return 'DATA_INTEGRITY_FAILURE'
  }
}

function snapshotPendingResult(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError()
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const kind = dataValue(descriptors.kind)
  const expected = kind === 'FOUND' ? ['kind', 'source', 'current'] : ['kind']
  const keys = Reflect.ownKeys(descriptors)
  if (keys.length !== expected.length || keys.some((key) => typeof key !== 'string')
    || expected.some((key) => !keys.includes(key))) throw new TypeError()
  return Object.fromEntries(expected.map((key) => [key, dataValue(descriptors[key])]))
}

function classifyInitializeResult(
  value: unknown,
): 'CONTINUE' | 'INITIALIZE_NOT_CONFIRMED' | 'OUTCOME_UNKNOWN' | 'DATA_INTEGRITY_FAILURE' {
  const classified = classifyMutationResult(value)
  if (classified === 'CONTINUE') return 'CONTINUE'
  if (classified === 'DATA_INTEGRITY_FAILURE') return classified
  if (classified === 'NOT_CONFIRMED') return 'INITIALIZE_NOT_CONFIRMED'
  return 'OUTCOME_UNKNOWN'
}

function classifyInitializeDiagnostic(
  value: unknown,
  outcome: 'CONTINUE' | 'INITIALIZE_NOT_CONFIRMED' | 'OUTCOME_UNKNOWN' | 'DATA_INTEGRITY_FAILURE',
): GalleryAdminPreviewGenerateDiagnosticCategory | null {
  if (outcome === 'DATA_INTEGRITY_FAILURE') return 'INITIALIZATION_INTEGRITY_FAILURE'
  if (outcome !== 'OUTCOME_UNKNOWN') return null
  try {
    const record = exactRecord(value, [
      'dispatchOutcome', 'reconciliation', 'mayContinueProcessing', 'safeRetry', 'cleanupAllowed',
    ])
    if (record.dispatchOutcome === 'EXECUTION_EXCEPTION') {
      return 'INITIALIZATION_EXECUTION_EXCEPTION'
    }
    if (record.dispatchOutcome === 'METADATA_INVALID') return 'INITIALIZATION_METADATA_INVALID'
    if (record.dispatchOutcome === 'OUTCOME_UNKNOWN') return 'INITIALIZATION_DISPATCH_UNKNOWN'
    const reconciliation = record.reconciliation === null
      ? null
      : exactRecord(record.reconciliation, ['decision', 'safeRetry'])
    return reconciliation?.decision === 'STILL_AMBIGUOUS'
      ? 'INITIALIZATION_RECONCILIATION_AMBIGUOUS'
      : 'INITIALIZATION_INTEGRITY_FAILURE'
  } catch {
    return 'INITIALIZATION_INTEGRITY_FAILURE'
  }
}

function safeReport(
  reporter: GalleryAdminPreviewGenerateDiagnosticReporter | undefined,
  category: GalleryAdminPreviewGenerateDiagnosticCategory,
  cause?: unknown,
): void {
  try {
    if (cause === undefined) reporter?.(category)
    else reporter?.(category, cause)
  } catch {
    // Diagnostics must never alter the workflow outcome.
  }
}

function reportProcessorFailure(reporter: GalleryAdminPreviewGenerateDiagnosticReporter | undefined, cause: unknown): void {
  if (!reporter) return
  try {
    safeReport(reporter, processorDiagnostic(cause),
      cause instanceof GalleryAdminPreviewSealedProcessorError ? cause.cause : undefined)
  } catch {
    safeReport(reporter, 'POST_CLAIM_READ_FAILURE')
  }
}

function classifyClaimResult(value: unknown): 'CONTINUE' | Exclude<GalleryAdminPreviewWorkflowOutcome, 'READY_CONFIRMED'> {
  const classified = classifyMutationResult(value)
  if (classified === 'CONTINUE') return 'CONTINUE'
  if (classified === 'DATA_INTEGRITY_FAILURE') return classified
  if (classified === 'NOT_CONFIRMED') return 'CLAIM_NOT_CONFIRMED'
  return 'OUTCOME_UNKNOWN'
}

function classifyMutationResult(
  value: unknown,
): 'CONTINUE' | 'NOT_CONFIRMED' | 'OUTCOME_UNKNOWN' | 'DATA_INTEGRITY_FAILURE' {
  try {
    const record = exactRecord(value, [
      'dispatchOutcome', 'reconciliation', 'mayContinueProcessing', 'safeRetry', 'cleanupAllowed',
    ])
    if (!['NOT_DISPATCHED', 'RESOLVED_ONE_ROW', 'RESOLVED_ZERO_ROWS', 'EXECUTION_EXCEPTION',
      'METADATA_INVALID', 'OUTCOME_UNKNOWN', 'INPUT_INTEGRITY_FAILURE']
      .includes(String(record.dispatchOutcome))
      || typeof record.mayContinueProcessing !== 'boolean'
      || record.safeRetry !== 'FORBIDDEN' || record.cleanupAllowed !== false) return 'DATA_INTEGRITY_FAILURE'
    const reconciliation = record.reconciliation === null ? null : snapshotReconciliation(record.reconciliation)
    if (record.reconciliation !== null && reconciliation === null) return 'DATA_INTEGRITY_FAILURE'
    if (record.mayContinueProcessing === true) {
      return reconciliation?.decision === 'CONFIRMED_COMMITTED' ? 'CONTINUE' : 'DATA_INTEGRITY_FAILURE'
    }
    if (reconciliation?.decision === 'DATA_INTEGRITY_FAILURE'
      || record.dispatchOutcome === 'INPUT_INTEGRITY_FAILURE') return 'DATA_INTEGRITY_FAILURE'
    if (reconciliation?.decision === 'CONFIRMED_NOT_COMMITTED'
      || (record.dispatchOutcome === 'NOT_DISPATCHED' && reconciliation === null)) return 'NOT_CONFIRMED'
    return 'OUTCOME_UNKNOWN'
  } catch {
    return 'DATA_INTEGRITY_FAILURE'
  }
}

function classifyReadFailure(cause: unknown): GalleryAdminPreviewWorkflowOutcome {
  try {
    if (cause instanceof GalleryAdminPreviewRepositoryError
      && cause.kind === 'DATA_INTEGRITY_FAILURE') return 'DATA_INTEGRITY_FAILURE'
  } catch {
    return 'OUTCOME_UNKNOWN'
  }
  return 'OUTCOME_UNKNOWN'
}

function classifyReadyResult(value: unknown): GalleryAdminPreviewWorkflowOutcome {
  try {
    const record = exactRecord(value, ['outcome', 'readyConfirmed', 'safeRetry', 'cleanupAllowed'])
    if (!['NOT_STARTED', 'READY_CONFIRMED', 'STATE_CHANGED', 'D1_OUTCOME_UNKNOWN',
      'DATA_INTEGRITY_FAILURE'].includes(String(record.outcome))
      || record.readyConfirmed !== (record.outcome === 'READY_CONFIRMED')
      || record.safeRetry !== 'FORBIDDEN' || record.cleanupAllowed !== false) return 'DATA_INTEGRITY_FAILURE'
    if (record.outcome === 'READY_CONFIRMED') return 'READY_CONFIRMED'
    if (record.outcome === 'STATE_CHANGED') return 'STATE_CHANGED'
    if (record.outcome === 'DATA_INTEGRITY_FAILURE') return 'DATA_INTEGRITY_FAILURE'
    return 'OUTCOME_UNKNOWN'
  } catch {
    return 'DATA_INTEGRITY_FAILURE'
  }
}

function classifyProcessorFailure(cause: unknown): GalleryAdminPreviewWorkflowOutcome {
  try {
    if (cause instanceof GalleryAdminPreviewSealedProcessorError) {
      if (cause.code === 'DATA_INTEGRITY_FAILURE') return 'DATA_INTEGRITY_FAILURE'
      if (cause.code === 'STATE_CHANGED' || cause.code === 'NOT_ELIGIBLE') return 'STATE_CHANGED'
    }
  } catch {
    return 'OUTCOME_UNKNOWN'
  }
  return 'OUTCOME_UNKNOWN'
}

function processorDiagnostic(cause: unknown): GalleryAdminPreviewGenerateDiagnosticCategory {
  try {
    if (cause instanceof GalleryAdminPreviewSealedProcessorError) {
      switch (cause.code) {
        case 'SOURCE_UNAVAILABLE': return 'ORIGINAL_READ_FAILURE'
        case 'WORKER_UNAVAILABLE': return 'IMAGE_WORKER_UNAVAILABLE'
        case 'WORKER_REJECTED': return 'IMAGE_WORKER_REJECTED'
        case 'PROCESSING_UNAVAILABLE': return 'IMAGE_PROCESSING_UNCONFIRMED'
        case 'DECODE_VALIDATION_FAILED': return 'IMAGE_THUMBNAIL_VALIDATION_FAILED'
      }
    }
  } catch {
    // Untrusted exceptions must not prevent the fixed diagnostic fallback.
  }
  return 'POST_CLAIM_READ_FAILURE'
}

function classifyPublisherFailure(cause: unknown): GalleryAdminPreviewWorkflowOutcome {
  try {
    if (cause instanceof GalleryAdminPreviewSealedPublisherError
      && cause.outcome === 'PUT_REJECTED_BEFORE_WRITE') return 'STATE_CHANGED'
  } catch {
    return 'OUTCOME_UNKNOWN'
  }
  return 'OUTCOME_UNKNOWN'
}

function snapshotReconciliation(value: unknown): { decision: string; safeRetry: 'FORBIDDEN' } | null {
  const record = exactRecord(value, ['decision', 'safeRetry'])
  if (!['CONFIRMED_COMMITTED', 'CONFIRMED_NOT_COMMITTED', 'STILL_AMBIGUOUS',
    'DATA_INTEGRITY_FAILURE'].includes(String(record.decision)) || record.safeRetry !== 'FORBIDDEN') return null
  return Object.freeze({ decision: String(record.decision), safeRetry: 'FORBIDDEN' })
}

function result(outcome: GalleryAdminPreviewWorkflowOutcome): GalleryAdminPreviewWorkflowResult {
  return Object.freeze({ outcome, safeRetry: 'FORBIDDEN' as const, cleanupAllowed: false as const })
}

function exactRecord(value: unknown, expected: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError()
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const keys = Reflect.ownKeys(descriptors)
  if (keys.length !== expected.length || keys.some((key) => typeof key !== 'string')
    || expected.some((key) => !keys.includes(key))) throw new TypeError()
  return Object.fromEntries(expected.map((key) => [key, dataValue(descriptors[key])]))
}

function dataValue(descriptor: PropertyDescriptor | undefined): unknown {
  if (!descriptor || descriptor.enumerable !== true || !('value' in descriptor)) throw new TypeError()
  return descriptor.value
}

function hasMethod(value: unknown, key: string): boolean {
  if (value === null || typeof value !== 'object') return false
  const method = Reflect.getOwnPropertyDescriptor(value, key)
    ?? Reflect.getOwnPropertyDescriptor(Object.getPrototypeOf(value), key)
  return method !== undefined && 'value' in method && typeof method.value === 'function'
}
