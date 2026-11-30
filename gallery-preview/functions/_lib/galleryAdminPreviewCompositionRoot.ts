import { SealedGalleryAdminPreviewClaimService } from './galleryAdminPreviewClaimService.ts'
import { SealedGalleryAdminPreviewFailedService } from './galleryAdminPreviewFailedService.ts'
import { SealedGalleryAdminPreviewInitializeService } from './galleryAdminPreviewInitializeService.ts'
import {
  TrustedGalleryAdminPreviewMutationCommandFactory,
} from './galleryAdminPreviewMutationCommandFactory.ts'
import { GalleryAdminPreviewOriginalReader } from './galleryAdminPreviewOriginalReader.ts'
import {
  TrustedGalleryAdminPreviewReconciliationOrchestrator,
} from './galleryAdminPreviewReconciliationOrchestrator.ts'
import { GalleryAdminPreviewRepository } from './galleryAdminPreviewRepository.ts'
import { createGalleryAdminPreviewReadyMutationRepository } from './galleryAdminPreviewReadyMutationRepository.ts'
import { createGalleryAdminPreviewReadyService } from './galleryAdminPreviewReadyService.ts'
import {
  createGalleryAdminPreviewSealedProcessor,
  GalleryAdminPreviewSealedProcessorError,
} from './galleryAdminPreviewSealedProcessor.ts'
import { createGalleryAdminPreviewSealedPublisher } from './galleryAdminPreviewSealedPublisher.ts'
import {
  createGalleryAdminPreviewWorkflowCoordinator,
  type GalleryAdminPreviewWorkflowResult,
} from './galleryAdminPreviewWorkflowCoordinator.ts'
import { GalleryImageWorkerClient } from './galleryImageWorkerClient.ts'
import type { GalleryAdminPreviewGenerateDiagnosticReporter } from './galleryAdminPreviewGenerationDiagnostics.ts'
import type {
  GalleryAdminPreviewD1RuntimeExceptionReporter,
} from './galleryAdminPreviewD1RuntimeDiagnostics.ts'

export interface GalleryAdminPreviewCompositionRootDependencies {
  readonly database: D1Database
  readonly previewBucket: R2Bucket
  readonly imageWorkerFetcher: Fetcher
  readonly now: () => string
  readonly nextRequestId: () => string
  readonly createAttemptId: () => string
  readonly reportDiagnostic?: GalleryAdminPreviewGenerateDiagnosticReporter
  readonly reportInitializeRunException?: GalleryAdminPreviewD1RuntimeExceptionReporter
  readonly enablePrePublicationFailureTransition?: boolean
}

export interface GalleryAdminPreviewCompositionRoot {
  processPendingPhoto(photoId: string): Promise<GalleryAdminPreviewWorkflowResult>
}

export function createGalleryAdminPreviewCompositionRoot(
  dependencies: Readonly<GalleryAdminPreviewCompositionRootDependencies>,
): GalleryAdminPreviewCompositionRoot {
  const snapshot = snapshotDependencies(dependencies)
  const repository = new GalleryAdminPreviewRepository(snapshot.database)
  const commandFactory = new TrustedGalleryAdminPreviewMutationCommandFactory({
    reader: repository,
    now: snapshot.now,
    createAttemptId: snapshot.createAttemptId,
  })
  const reconciliationOrchestrator = new TrustedGalleryAdminPreviewReconciliationOrchestrator(repository)
  const initializeStatementRunner = createStatementRunner(
    snapshot.database,
    snapshot.reportInitializeRunException,
  )
  const statementRunner = createStatementRunner(snapshot.database)
  const initializeService = new SealedGalleryAdminPreviewInitializeService({
    commandFactory,
    statementRunner: initializeStatementRunner,
    reconciliationOrchestrator,
  })
  const claimService = new SealedGalleryAdminPreviewClaimService({
    commandFactory,
    statementRunner,
    reconciliationOrchestrator,
  })
  const originalReader = new GalleryAdminPreviewOriginalReader(snapshot.previewBucket)
  const imageWorker = new GalleryImageWorkerClient(snapshot.imageWorkerFetcher)
  const processor = createGalleryAdminPreviewSealedProcessor({
    contextReader: repository,
    originalReader,
    imageWorker,
    nextRequestId: snapshot.nextRequestId,
  })
  const publisher = createGalleryAdminPreviewSealedPublisher({
    processor,
    previewBucket: snapshot.previewBucket,
  })
  const readyRepository = createGalleryAdminPreviewReadyMutationRepository({
    database: snapshot.database,
    reader: repository,
    now: snapshot.now,
  })
  const readyService = createGalleryAdminPreviewReadyService({ publisher, readyRepository })
  const failedService = snapshot.enablePrePublicationFailureTransition
    ? new SealedGalleryAdminPreviewFailedService({ commandFactory, statementRunner, reconciliationOrchestrator })
    : undefined
  const coordinator = createGalleryAdminPreviewWorkflowCoordinator({
    pendingReader: repository,
    initializeService,
    claimService,
    processor: failedService ? {
      async process(photoId) {
        try {
          return await processor.process(photoId)
        } catch (cause) {
          // The coordinator calls this only after confirming its own claim.
          // The publisher has not received a capability at this boundary.
          if (cause instanceof GalleryAdminPreviewSealedProcessorError && cause.prePublicationAttemptId) {
            try {
              await failedService.failed(photoId, cause.prePublicationAttemptId)
            } catch {
              // Preserve the original failure and leave uncertain D1 outcomes fenced.
            }
          }
          throw cause
        }
      },
    } : processor,
    publisher,
    readyService,
    reportDiagnostic: snapshot.reportDiagnostic,
  })

  const processPendingPhoto = coordinator.run.bind(coordinator)

  return Object.freeze({ processPendingPhoto })
}

function snapshotDependencies(value: unknown): GalleryAdminPreviewCompositionRootDependencies {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError()
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const expected = [
      'database', 'previewBucket', 'imageWorkerFetcher', 'now', 'nextRequestId', 'createAttemptId',
    ] as const
    const keys = Reflect.ownKeys(descriptors)
    const optional = ['reportDiagnostic', 'reportInitializeRunException', 'enablePrePublicationFailureTransition'] as const
    const allowed = new Set<string>([...expected, ...optional])
    if (keys.length < expected.length || keys.length > expected.length + optional.length
      || keys.some((key) => typeof key !== 'string' || !allowed.has(key))
      || expected.some((key) => !keys.includes(key))) throw new TypeError()
    const snapshot = Object.fromEntries(expected.map((key) => [key, dataValue(descriptors[key])]))
    if (!hasMethod(snapshot.database, 'prepare')
      || !hasMethod(snapshot.previewBucket, 'get')
      || !hasMethod(snapshot.previewBucket, 'put')
      || !hasMethod(snapshot.imageWorkerFetcher, 'fetch')
      || typeof snapshot.now !== 'function'
      || typeof snapshot.nextRequestId !== 'function'
      || typeof snapshot.createAttemptId !== 'function') throw new TypeError()
    const reportDiagnostic = keys.includes('reportDiagnostic')
      ? dataValue(descriptors.reportDiagnostic)
      : undefined
    const reportInitializeRunException = keys.includes('reportInitializeRunException')
      ? dataValue(descriptors.reportInitializeRunException)
      : undefined
    if (reportDiagnostic !== undefined && typeof reportDiagnostic !== 'function') throw new TypeError()
    if (reportInitializeRunException !== undefined
      && typeof reportInitializeRunException !== 'function') throw new TypeError()
    const enablePrePublicationFailureTransition = keys.includes('enablePrePublicationFailureTransition')
      ? dataValue(descriptors.enablePrePublicationFailureTransition)
      : undefined
    if (enablePrePublicationFailureTransition !== undefined
      && typeof enablePrePublicationFailureTransition !== 'boolean') throw new TypeError()
    return Object.freeze({
      ...snapshot,
      reportDiagnostic,
      reportInitializeRunException,
      enablePrePublicationFailureTransition,
    }) as unknown as GalleryAdminPreviewCompositionRootDependencies
  } catch {
    throw new TypeError('Trusted local Gallery Admin Preview dependencies are required.')
  }
}

function createStatementRunner(
  database: D1Database,
  reportRunException?: GalleryAdminPreviewD1RuntimeExceptionReporter,
) {
  return Object.freeze({
    prepare(sql: string, parameters: readonly unknown[]) {
      const statement = database.prepare(sql).bind(...parameters)
      return Object.freeze({
        async dispatch() {
          let response: unknown
          try {
            response = await statement.run()
          } catch (cause) {
            try {
              reportRunException?.(cause)
            } catch {
              // Restricted diagnostics must not replace the authoritative D1 rejection.
            }
            throw cause
          }
          let changes: unknown
          try {
            changes = readChanges(response)
          } catch {
            changes = undefined
          }
          return Object.freeze({ changes })
        },
      })
    },
  })
}

function readChanges(value: unknown): unknown {
  const meta = ownDataProperty(value, 'meta')
  return ownDataProperty(meta, 'changes')
}

function ownDataProperty(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object') throw new TypeError()
  const descriptor = Reflect.getOwnPropertyDescriptor(value, key)
  return dataValue(descriptor)
}

function dataValue(descriptor: PropertyDescriptor | undefined): unknown {
  if (!descriptor || descriptor.enumerable !== true || !('value' in descriptor)) throw new TypeError()
  return descriptor.value
}

function hasMethod(value: unknown, key: string): boolean {
  try {
    if (value === null || typeof value !== 'object') return false
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key)
      ?? Reflect.getOwnPropertyDescriptor(Object.getPrototypeOf(value), key)
    return descriptor !== undefined && 'value' in descriptor && typeof descriptor.value === 'function'
  } catch {
    return false
  }
}
