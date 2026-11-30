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
  ClaimProcessingCommand,
  GalleryAdminPreviewReconciliationResult,
} from './galleryAdminPreviewReconciliation.ts'

export type GalleryAdminPreviewClaimDispatchOutcome =
  | 'NOT_DISPATCHED'
  | 'RESOLVED_ONE_ROW'
  | 'RESOLVED_ZERO_ROWS'
  | 'OUTCOME_UNKNOWN'
  | 'INPUT_INTEGRITY_FAILURE'

export interface GalleryAdminPreviewClaimResult {
  readonly dispatchOutcome: GalleryAdminPreviewClaimDispatchOutcome
  readonly reconciliation: GalleryAdminPreviewReconciliationResult | null
  readonly mayContinueProcessing: boolean
  readonly safeRetry: 'FORBIDDEN'
  readonly cleanupAllowed: false
}

export interface GalleryAdminPreviewClaimPreparedStatement {
  dispatch(): Promise<unknown>
}

export interface GalleryAdminPreviewClaimStatementRunner {
  prepare(
    sql: string,
    parameters: readonly unknown[],
  ): GalleryAdminPreviewClaimPreparedStatement
}

export interface GalleryAdminPreviewClaimServiceDependencies {
  readonly commandFactory: GalleryAdminPreviewMutationCommandFactory
  readonly statementRunner: GalleryAdminPreviewClaimStatementRunner
  readonly reconciliationOrchestrator: GalleryAdminPreviewReconciliationOrchestrator
}

export interface GalleryAdminPreviewClaimService {
  claim(photoId: string): Promise<GalleryAdminPreviewClaimResult>
}

export const GALLERY_ADMIN_PREVIEW_CLAIM_SQL = `
  UPDATE gallery_admin_preview_derivatives AS current
  SET status = 'PROCESSING',
      version = 2,
      attempt_id = ?,
      object_key = ?,
      claimed_source_sha256 = ?,
      revision = revision + 1,
      updated_at = ?
  WHERE current.photo_id = ?
    AND current.status = 'PENDING'
    AND current.version = 1
    AND current.revision = 0
    AND current.created_at = ?
    AND current.updated_at <= ?
    AND current.attempt_id IS NULL
    AND current.object_key IS NULL
    AND current.claimed_source_sha256 IS NULL
    AND current.source_sha256 IS NULL
    AND current.mime_type IS NULL
    AND current.byte_length IS NULL
    AND current.width IS NULL
    AND current.height IS NULL
    AND current.error_code IS NULL
    AND current.completed_at IS NULL
    AND EXISTS (
      SELECT 1
      FROM gallery_photos AS photo
      WHERE photo.id = current.photo_id
        AND photo.status = 'pending'
        AND photo.original_sha256 = ?
    )
    AND NOT EXISTS (
      SELECT 1
      FROM gallery_admin_preview_attempts AS history
      WHERE history.photo_id = current.photo_id
    )
`

export class SealedGalleryAdminPreviewClaimService
implements GalleryAdminPreviewClaimService {
  private readonly commandFactory: GalleryAdminPreviewMutationCommandFactory
  private readonly statementRunner: GalleryAdminPreviewClaimStatementRunner
  private readonly reconciliationOrchestrator: GalleryAdminPreviewReconciliationOrchestrator

  constructor(dependencies: GalleryAdminPreviewClaimServiceDependencies) {
    this.commandFactory = dependencies.commandFactory
    this.statementRunner = dependencies.statementRunner
    this.reconciliationOrchestrator = dependencies.reconciliationOrchestrator
  }

  async claim(photoId: string): Promise<GalleryAdminPreviewClaimResult> {
    if (!isCanonicalGalleryPhotoId(photoId)) return terminal('INPUT_INTEGRITY_FAILURE')

    let command: Readonly<ClaimProcessingCommand>
    try {
      command = await this.commandFactory.createClaim(photoId)
    } catch (cause) {
      return terminal(factoryFailureOutcome(cause))
    }

    const snapshot = snapshotClaimCommand(command)
    if (snapshot === null || snapshot.photoId !== photoId) {
      return terminal('INPUT_INTEGRITY_FAILURE')
    }

    let prepared: GalleryAdminPreviewClaimPreparedStatement
    try {
      prepared = this.statementRunner.prepare(
        GALLERY_ADMIN_PREVIEW_CLAIM_SQL,
        Object.freeze([
          snapshot.attemptId,
          snapshot.exactObjectKey,
          snapshot.claimedSourceSha256,
          snapshot.updatedAt,
          snapshot.photoId,
          snapshot.expectedCreatedAt,
          snapshot.updatedAt,
          snapshot.claimedSourceSha256,
        ]),
      )
      if (prepared === null || typeof prepared !== 'object'
        || typeof prepared.dispatch !== 'function') return terminal('NOT_DISPATCHED')
    } catch {
      return terminal('NOT_DISPATCHED')
    }

    let dispatchOutcome: GalleryAdminPreviewClaimDispatchOutcome
    try {
      dispatchOutcome = parseDispatchOutcome(await prepared.dispatch())
    } catch {
      dispatchOutcome = 'OUTCOME_UNKNOWN'
    }

    let reconciliation: GalleryAdminPreviewReconciliationResult
    try {
      reconciliation = await this.reconciliationOrchestrator.reconcileClaim(snapshot)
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
  dispatchOutcome: GalleryAdminPreviewClaimDispatchOutcome,
  reconciliation: GalleryAdminPreviewReconciliationResult,
): GalleryAdminPreviewClaimResult {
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
): GalleryAdminPreviewClaimResult {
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

function snapshotClaimCommand(value: unknown): Readonly<ClaimProcessingCommand> | null {
  const record = exactRecord(value, [
    'photoId', 'expectedCreatedAt', 'attemptId', 'exactObjectKey',
    'claimedSourceSha256', 'updatedAt',
  ])
  if (record === null || !isCanonicalGalleryPhotoId(record.photoId)
    || !canonicalTimestamp(record.expectedCreatedAt) || !canonicalTimestamp(record.updatedAt)
    || record.updatedAt < record.expectedCreatedAt
    || !isCanonicalGalleryAdminPreviewAttemptId(record.attemptId)
    || typeof record.claimedSourceSha256 !== 'string'
    || !/^[0-9a-f]{64}$/u.test(record.claimedSourceSha256)
    || record.exactObjectKey
      !== `admin-preview/${record.photoId}/v2/${record.attemptId}/preview.webp`) return null
  return Object.freeze({
    photoId: record.photoId,
    expectedCreatedAt: record.expectedCreatedAt,
    attemptId: record.attemptId,
    exactObjectKey: record.exactObjectKey,
    claimedSourceSha256: record.claimedSourceSha256,
    updatedAt: record.updatedAt,
  })
}

function parseDispatchOutcome(value: unknown): GalleryAdminPreviewClaimDispatchOutcome {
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
