import {
  isCanonicalGalleryAdminPreviewAttemptId,
  isCanonicalGalleryPhotoId,
} from './galleryAdminPreviewModel.ts'
import {
  GalleryAdminPreviewMutationCommandFactoryError,
  type GalleryAdminPreviewMutationCommandFactory,
} from './galleryAdminPreviewMutationCommandFactory.ts'
import type {
  GalleryAdminPreviewReconciliationOrchestrator,
} from './galleryAdminPreviewReconciliationOrchestrator.ts'
import type {
  CompleteFailedCommand,
  GalleryAdminPreviewReconciliationResult,
} from './galleryAdminPreviewReconciliation.ts'

export type GalleryAdminPreviewFailedDispatchOutcome =
  | 'NOT_DISPATCHED'
  | 'RESOLVED_ONE_ROW'
  | 'RESOLVED_ZERO_ROWS'
  | 'OUTCOME_UNKNOWN'
  | 'INPUT_INTEGRITY_FAILURE'

export interface GalleryAdminPreviewFailedResult {
  readonly dispatchOutcome: GalleryAdminPreviewFailedDispatchOutcome
  readonly reconciliation: GalleryAdminPreviewReconciliationResult | null
  readonly mayContinueProcessing: boolean
  readonly safeRetry: 'FORBIDDEN'
  readonly cleanupAllowed: false
}

export interface GalleryAdminPreviewFailedPreparedStatement {
  dispatch(): Promise<unknown>
}

export interface GalleryAdminPreviewFailedStatementRunner {
  prepare(
    sql: string,
    parameters: readonly unknown[],
  ): GalleryAdminPreviewFailedPreparedStatement
}

export interface GalleryAdminPreviewFailedServiceDependencies {
  readonly commandFactory: GalleryAdminPreviewMutationCommandFactory
  readonly statementRunner: GalleryAdminPreviewFailedStatementRunner
  readonly reconciliationOrchestrator: GalleryAdminPreviewReconciliationOrchestrator
}

export interface GalleryAdminPreviewFailedService {
  failed(photoId: string, expectedAttemptId?: string): Promise<GalleryAdminPreviewFailedResult>
}

export const GALLERY_ADMIN_PREVIEW_FAILED_SQL = `
  UPDATE gallery_admin_preview_derivatives AS current
  SET status = 'FAILED',
      error_code = ?,
      revision = revision + 1,
      updated_at = ?
  WHERE current.photo_id = ?
    AND current.status = 'PROCESSING'
    AND current.version = 2
    AND current.revision = 1
    AND current.created_at = ?
    AND current.updated_at <= ?
    AND current.attempt_id = ?
    AND current.object_key = ?
    AND current.claimed_source_sha256 IS NOT NULL
    AND current.source_sha256 IS NULL
    AND current.mime_type IS NULL
    AND current.byte_length IS NULL
    AND current.width IS NULL
    AND current.height IS NULL
    AND current.error_code IS NULL
    AND current.completed_at IS NULL
    AND EXISTS (
      SELECT 1
      FROM gallery_admin_preview_attempts AS history
      WHERE history.photo_id = current.photo_id
        AND history.version = current.version
        AND history.attempt_id = current.attempt_id
        AND history.exact_object_key = current.object_key
        AND history.attempt_status = 'PROCESSING'
        AND history.claimed_source_sha256 = current.claimed_source_sha256
        AND history.source_sha256 IS NULL
        AND history.put_outcome = 'UNKNOWN'
        AND history.created_at = ?
        AND history.updated_at = history.created_at
        AND history.completed_at IS NULL
    )
`

const PRE_PUBLICATION_FAILED_SQL = `${GALLERY_ADMIN_PREVIEW_FAILED_SQL}
    AND EXISTS (
      SELECT 1 FROM gallery_photos AS photo
      WHERE photo.id = current.photo_id
        AND photo.status = 'pending'
        AND photo.original_sha256 = current.claimed_source_sha256
    )
`

export class SealedGalleryAdminPreviewFailedService
implements GalleryAdminPreviewFailedService {
  private readonly commandFactory: GalleryAdminPreviewMutationCommandFactory
  private readonly statementRunner: GalleryAdminPreviewFailedStatementRunner
  private readonly reconciliationOrchestrator: GalleryAdminPreviewReconciliationOrchestrator

  constructor(dependencies: GalleryAdminPreviewFailedServiceDependencies) {
    this.commandFactory = dependencies.commandFactory
    this.statementRunner = dependencies.statementRunner
    this.reconciliationOrchestrator = dependencies.reconciliationOrchestrator
  }

  async failed(photoId: string, expectedAttemptId?: string): Promise<GalleryAdminPreviewFailedResult> {
    if (!isCanonicalGalleryPhotoId(photoId)
      || (expectedAttemptId !== undefined && !isCanonicalGalleryAdminPreviewAttemptId(expectedAttemptId))) {
      return terminal('INPUT_INTEGRITY_FAILURE')
    }

    let command: Readonly<CompleteFailedCommand>
    try {
      command = await this.commandFactory.createFailed(photoId)
    } catch (cause) {
      return terminal(factoryFailureOutcome(cause))
    }

    const snapshot = snapshotFailedCommand(command)
    if (snapshot === null || snapshot.photoId !== photoId) {
      return terminal('INPUT_INTEGRITY_FAILURE')
    }
    if (expectedAttemptId !== undefined && snapshot.attemptId !== expectedAttemptId) {
      return terminal('NOT_DISPATCHED')
    }

    let prepared: GalleryAdminPreviewFailedPreparedStatement
    try {
      prepared = this.statementRunner.prepare(
        expectedAttemptId === undefined ? GALLERY_ADMIN_PREVIEW_FAILED_SQL : PRE_PUBLICATION_FAILED_SQL,
        Object.freeze([
          snapshot.errorCode,
          snapshot.updatedAt,
          snapshot.photoId,
          snapshot.expectedCreatedAt,
          snapshot.updatedAt,
          snapshot.attemptId,
          snapshot.exactObjectKey,
          snapshot.attemptCreatedAt,
        ]),
      )
      if (prepared === null || typeof prepared !== 'object'
        || typeof prepared.dispatch !== 'function') return terminal('NOT_DISPATCHED')
    } catch {
      return terminal('NOT_DISPATCHED')
    }

    let dispatchOutcome: GalleryAdminPreviewFailedDispatchOutcome
    try {
      dispatchOutcome = parseDispatchOutcome(await prepared.dispatch())
    } catch {
      dispatchOutcome = 'OUTCOME_UNKNOWN'
    }

    let reconciliation: GalleryAdminPreviewReconciliationResult
    try {
      reconciliation = await this.reconciliationOrchestrator.reconcileFailed(snapshot)
    } catch {
      reconciliation = Object.freeze({
        decision: 'STILL_AMBIGUOUS',
        safeRetry: 'FORBIDDEN',
      })
    }
    const safeReconciliation = snapshotReconciliation(reconciliation)
    if (safeReconciliation === null) {
      return result(dispatchOutcome, Object.freeze({
        decision: 'DATA_INTEGRITY_FAILURE',
        safeRetry: 'FORBIDDEN',
      }))
    }
    return result(dispatchOutcome, safeReconciliation)
  }
}

function result(
  dispatchOutcome: GalleryAdminPreviewFailedDispatchOutcome,
  reconciliation: GalleryAdminPreviewReconciliationResult,
): GalleryAdminPreviewFailedResult {
  return Object.freeze({
    dispatchOutcome,
    reconciliation,
    mayContinueProcessing: reconciliation.decision === 'CONFIRMED_COMMITTED',
    safeRetry: 'FORBIDDEN',
    cleanupAllowed: false,
  })
}

function terminal(
  dispatchOutcome: 'NOT_DISPATCHED' | 'INPUT_INTEGRITY_FAILURE',
): GalleryAdminPreviewFailedResult {
  return Object.freeze({
    dispatchOutcome,
    reconciliation: null,
    mayContinueProcessing: false,
    safeRetry: 'FORBIDDEN',
    cleanupAllowed: false,
  })
}

function factoryFailureOutcome(
  cause: unknown,
): 'NOT_DISPATCHED' | 'INPUT_INTEGRITY_FAILURE' {
  try {
    if (cause instanceof GalleryAdminPreviewMutationCommandFactoryError) {
      return cause.kind === 'DATA_INTEGRITY_FAILURE'
        ? 'INPUT_INTEGRITY_FAILURE'
        : 'NOT_DISPATCHED'
    }
  } catch {
    return 'INPUT_INTEGRITY_FAILURE'
  }
  return 'INPUT_INTEGRITY_FAILURE'
}

function snapshotFailedCommand(value: unknown): Readonly<CompleteFailedCommand> | null {
  const record = exactRecord(value, [
    'photoId', 'expectedCreatedAt', 'attemptCreatedAt', 'attemptId',
    'exactObjectKey', 'errorCode', 'updatedAt',
  ])
  if (record === null || !isCanonicalGalleryPhotoId(record.photoId)
    || !canonicalTimestamp(record.expectedCreatedAt)
    || !canonicalTimestamp(record.attemptCreatedAt)
    || !canonicalTimestamp(record.updatedAt)
    || record.attemptCreatedAt < record.expectedCreatedAt
    || record.updatedAt < record.attemptCreatedAt
    || !isCanonicalGalleryAdminPreviewAttemptId(record.attemptId)
    || record.exactObjectKey
      !== `admin-preview/${record.photoId}/v2/${record.attemptId}/preview.webp`
    || record.errorCode !== 'PROCESSING_FAILED') return null
  return Object.freeze({
    photoId: record.photoId,
    expectedCreatedAt: record.expectedCreatedAt,
    attemptCreatedAt: record.attemptCreatedAt,
    attemptId: record.attemptId,
    exactObjectKey: record.exactObjectKey,
    errorCode: 'PROCESSING_FAILED',
    updatedAt: record.updatedAt,
  })
}

function parseDispatchOutcome(value: unknown): GalleryAdminPreviewFailedDispatchOutcome {
  const record = exactRecord(value, ['changes'])
  if (record === null || !Number.isSafeInteger(record.changes)) return 'OUTCOME_UNKNOWN'
  if (record.changes === 1) return 'RESOLVED_ONE_ROW'
  if (record.changes === 0) return 'RESOLVED_ZERO_ROWS'
  return 'OUTCOME_UNKNOWN'
}

function snapshotReconciliation(
  value: unknown,
): GalleryAdminPreviewReconciliationResult | null {
  const record = exactRecord(value, ['decision', 'safeRetry'])
  if (record === null || ![
    'CONFIRMED_COMMITTED',
    'CONFIRMED_NOT_COMMITTED',
    'STILL_AMBIGUOUS',
    'DATA_INTEGRITY_FAILURE',
  ].includes(String(record.decision)) || record.safeRetry !== 'FORBIDDEN') return null
  return Object.freeze({
    decision: record.decision,
    safeRetry: 'FORBIDDEN',
  }) as GalleryAdminPreviewReconciliationResult
}

function exactRecord(
  value: unknown,
  requiredKeys: readonly string[],
): Readonly<Record<string, unknown>> | null {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const keys = Reflect.ownKeys(value)
    if (keys.length !== requiredKeys.length || keys.some((key) => typeof key !== 'string')
      || requiredKeys.some((key) => !keys.includes(key))) return null
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of requiredKeys) {
      const descriptor = descriptors[key]
      if (!descriptor || descriptor.enumerable !== true
        || !Object.prototype.hasOwnProperty.call(descriptor, 'value')
        || typeof descriptor.get === 'function' || typeof descriptor.set === 'function') return null
      const field = descriptor.value
      if (field !== null && (typeof field === 'object' || typeof field === 'function'
        || typeof field === 'symbol')) return null
      snapshot[key] = field
    }
    return Object.freeze(snapshot)
  } catch {
    return null
  }
}

function canonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return false
  const milliseconds = Date.parse(value)
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value
}
