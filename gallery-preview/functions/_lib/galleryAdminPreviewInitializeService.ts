import { isCanonicalGalleryPhotoId } from './galleryAdminPreviewModel.ts'
import {
  GalleryAdminPreviewMutationCommandFactoryError,
  type GalleryAdminPreviewMutationCommandFactory,
} from './galleryAdminPreviewMutationCommandFactory.ts'
import type {
  GalleryAdminPreviewReconciliationOrchestrator,
} from './galleryAdminPreviewReconciliationOrchestrator.ts'
import type {
  GalleryAdminPreviewReconciliationResult,
  InitializePendingCommand,
} from './galleryAdminPreviewReconciliation.ts'

export type GalleryAdminPreviewInitializeDispatchOutcome =
  | 'NOT_DISPATCHED'
  | 'RESOLVED_ONE_ROW'
  | 'RESOLVED_ZERO_ROWS'
  | 'EXECUTION_EXCEPTION'
  | 'METADATA_INVALID'
  | 'OUTCOME_UNKNOWN'
  | 'INPUT_INTEGRITY_FAILURE'

export interface GalleryAdminPreviewInitializeResult {
  readonly dispatchOutcome: GalleryAdminPreviewInitializeDispatchOutcome
  readonly reconciliation: GalleryAdminPreviewReconciliationResult | null
  readonly mayContinueProcessing: boolean
  readonly safeRetry: 'FORBIDDEN'
  readonly cleanupAllowed: false
}

export interface GalleryAdminPreviewInitializePreparedStatement {
  dispatch(): Promise<unknown>
}

export interface GalleryAdminPreviewInitializeStatementRunner {
  prepare(
    sql: string,
    parameters: readonly unknown[],
  ): GalleryAdminPreviewInitializePreparedStatement
}

export interface GalleryAdminPreviewInitializeServiceDependencies {
  readonly commandFactory: GalleryAdminPreviewMutationCommandFactory
  readonly statementRunner: GalleryAdminPreviewInitializeStatementRunner
  readonly reconciliationOrchestrator: GalleryAdminPreviewReconciliationOrchestrator
}

export interface GalleryAdminPreviewInitializeService {
  initialize(photoId: string): Promise<GalleryAdminPreviewInitializeResult>
}

export const GALLERY_ADMIN_PREVIEW_INITIALIZE_SQL = `
  INSERT INTO gallery_admin_preview_derivatives (
    photo_id, version, status, attempt_id, object_key,
    source_sha256, mime_type, byte_length, width, height, error_code,
    revision, created_at, updated_at, completed_at, claimed_source_sha256
  )
  SELECT
    photo.id, 1, 'PENDING', NULL, NULL,
    NULL, NULL, NULL, NULL, NULL, NULL,
    0, ?, ?, NULL, NULL
  FROM gallery_photos AS photo
  WHERE photo.id = ?
    AND photo.status = 'pending'
    AND NOT EXISTS (
      SELECT 1
      FROM gallery_admin_preview_derivatives AS current
      WHERE current.photo_id = ?
    )
`

export class SealedGalleryAdminPreviewInitializeService
implements GalleryAdminPreviewInitializeService {
  private readonly commandFactory: GalleryAdminPreviewMutationCommandFactory
  private readonly statementRunner: GalleryAdminPreviewInitializeStatementRunner
  private readonly reconciliationOrchestrator: GalleryAdminPreviewReconciliationOrchestrator

  constructor(dependencies: GalleryAdminPreviewInitializeServiceDependencies) {
    this.commandFactory = dependencies.commandFactory
    this.statementRunner = dependencies.statementRunner
    this.reconciliationOrchestrator = dependencies.reconciliationOrchestrator
  }

  async initialize(photoId: string): Promise<GalleryAdminPreviewInitializeResult> {
    if (!isCanonicalGalleryPhotoId(photoId)) return terminal('INPUT_INTEGRITY_FAILURE')

    let command: Readonly<InitializePendingCommand>
    try {
      command = await this.commandFactory.createInitialize(photoId)
    } catch (cause) {
      return terminal(factoryFailureOutcome(cause))
    }

    const snapshot = snapshotInitializeCommand(command)
    if (snapshot === null || snapshot.photoId !== photoId) {
      return terminal('INPUT_INTEGRITY_FAILURE')
    }

    let prepared: GalleryAdminPreviewInitializePreparedStatement
    try {
      prepared = this.statementRunner.prepare(
        GALLERY_ADMIN_PREVIEW_INITIALIZE_SQL,
        Object.freeze([
          snapshot.createdAt,
          snapshot.updatedAt,
          snapshot.photoId,
          snapshot.photoId,
        ]),
      )
      if (prepared === null || typeof prepared !== 'object'
        || typeof prepared.dispatch !== 'function') return terminal('NOT_DISPATCHED')
    } catch {
      return terminal('NOT_DISPATCHED')
    }

    let dispatchOutcome: GalleryAdminPreviewInitializeDispatchOutcome
    try {
      const response = await prepared.dispatch()
      dispatchOutcome = parseDispatchOutcome(response)
    } catch {
      dispatchOutcome = 'EXECUTION_EXCEPTION'
    }

    let reconciliation: GalleryAdminPreviewReconciliationResult
    try {
      reconciliation = await this.reconciliationOrchestrator.reconcileInitialize(snapshot)
    } catch {
      reconciliation = Object.freeze({
        decision: 'STILL_AMBIGUOUS',
        safeRetry: 'FORBIDDEN',
      })
    }
    const safeReconciliation = snapshotReconciliation(reconciliation)
    if (safeReconciliation === null) {
      return Object.freeze({
        dispatchOutcome,
        reconciliation: Object.freeze({
          decision: 'DATA_INTEGRITY_FAILURE',
          safeRetry: 'FORBIDDEN',
        }),
        mayContinueProcessing: false,
        safeRetry: 'FORBIDDEN',
        cleanupAllowed: false,
      })
    }
    return Object.freeze({
      dispatchOutcome,
      reconciliation: safeReconciliation,
      mayContinueProcessing: safeReconciliation.decision === 'CONFIRMED_COMMITTED',
      safeRetry: 'FORBIDDEN',
      cleanupAllowed: false,
    })
  }
}

function terminal(
  dispatchOutcome: 'NOT_DISPATCHED' | 'INPUT_INTEGRITY_FAILURE',
): GalleryAdminPreviewInitializeResult {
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

function snapshotInitializeCommand(value: unknown): Readonly<InitializePendingCommand> | null {
  const record = exactRecord(value, ['photoId', 'createdAt', 'updatedAt'])
  if (record === null || !isCanonicalGalleryPhotoId(record.photoId)
    || !canonicalTimestamp(record.createdAt) || !canonicalTimestamp(record.updatedAt)
    || record.updatedAt < record.createdAt) return null
  return Object.freeze({
    photoId: record.photoId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  })
}

function parseDispatchOutcome(value: unknown): GalleryAdminPreviewInitializeDispatchOutcome {
  const record = exactRecord(value, ['changes'])
  if (record === null || !Number.isSafeInteger(record.changes)) return 'METADATA_INVALID'
  if (record.changes === 1) return 'RESOLVED_ONE_ROW'
  if (record.changes === 0) return 'RESOLVED_ZERO_ROWS'
  return 'METADATA_INVALID'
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
