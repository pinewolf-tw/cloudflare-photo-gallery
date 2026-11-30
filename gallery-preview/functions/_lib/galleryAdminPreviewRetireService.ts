import { isCanonicalGalleryPhotoId } from './galleryAdminPreviewModel.ts'
import {
  GalleryAdminPreviewMutationCommandFactoryError,
  type GalleryAdminPreviewMutationCommandFactory,
} from './galleryAdminPreviewMutationCommandFactory.ts'
import type {
  GalleryAdminPreviewCurrentState,
  GalleryPhotoStatus,
} from './galleryAdminPreviewRepository.ts'
import {
  classifyRetirePreview,
  type GalleryAdminPreviewReconciliationResult,
  type RetirePreviewCommand,
} from './galleryAdminPreviewReconciliation.ts'
import type {
  GalleryAdminPreviewReconciliationOrchestrator,
} from './galleryAdminPreviewReconciliationOrchestrator.ts'

export type GalleryAdminPreviewRetireDispatchOutcome =
  | 'NOT_DISPATCHED'
  | 'RESOLVED_ONE_ROW'
  | 'RESOLVED_ZERO_ROWS'
  | 'OUTCOME_UNKNOWN'
  | 'INPUT_INTEGRITY_FAILURE'

export interface GalleryAdminPreviewRetireResult {
  readonly dispatchOutcome: GalleryAdminPreviewRetireDispatchOutcome
  readonly reconciliation: GalleryAdminPreviewReconciliationResult | null
  readonly mayContinueProcessing: boolean
  readonly safeRetry: 'FORBIDDEN'
  readonly cleanupAllowed: false
}

export interface GalleryAdminPreviewRetirePreparedStatement {
  dispatch(): Promise<unknown>
}

export interface GalleryAdminPreviewRetireStatementRunner {
  prepare(sql: string, parameters: readonly unknown[]): GalleryAdminPreviewRetirePreparedStatement
}

export interface GalleryAdminPreviewRetireServiceDependencies {
  readonly commandFactory: GalleryAdminPreviewMutationCommandFactory
  readonly statementRunner: GalleryAdminPreviewRetireStatementRunner
  readonly reconciliationOrchestrator: GalleryAdminPreviewReconciliationOrchestrator
}

export interface GalleryAdminPreviewRetireService {
  retire(photoId: string): Promise<GalleryAdminPreviewRetireResult>
}

export const GALLERY_ADMIN_PREVIEW_RETIRE_SQL = `
  UPDATE gallery_admin_preview_derivatives AS current
  SET status = 'RETIRED', revision = revision + 1, updated_at = ?
  WHERE current.photo_id = ?
    AND current.status = ? AND current.status != 'RETIRED'
    AND current.version = ? AND current.revision = ?
    AND current.created_at = ? AND current.updated_at = ?
    AND current.attempt_id IS ? AND current.object_key IS ?
    AND current.claimed_source_sha256 IS ? AND current.source_sha256 IS ?
    AND current.mime_type IS ? AND current.byte_length IS ?
    AND current.width IS ? AND current.height IS ?
    AND current.error_code IS ? AND current.completed_at IS ?
    AND (
      (? = 'PENDING' AND NOT EXISTS (
        SELECT 1 FROM gallery_admin_preview_attempts AS absent_history
        WHERE absent_history.photo_id = current.photo_id
      ))
      OR
      (? IN ('PROCESSING', 'READY', 'FAILED') AND EXISTS (
        SELECT 1 FROM gallery_admin_preview_attempts AS history
        WHERE history.photo_id = current.photo_id
          AND history.version = ? AND history.attempt_id = ?
          AND history.exact_object_key = ? AND history.attempt_status = ?
          AND history.claimed_source_sha256 IS ? AND history.source_sha256 IS ?
          AND history.put_outcome = ? AND history.created_at = ?
          AND history.updated_at = ? AND history.completed_at IS ?
      ))
    )
`

export class SealedGalleryAdminPreviewRetireService implements GalleryAdminPreviewRetireService {
  private readonly commandFactory: GalleryAdminPreviewMutationCommandFactory
  private readonly statementRunner: GalleryAdminPreviewRetireStatementRunner
  private readonly reconciliationOrchestrator: GalleryAdminPreviewReconciliationOrchestrator

  constructor(dependencies: GalleryAdminPreviewRetireServiceDependencies) {
    this.commandFactory = dependencies.commandFactory
    this.statementRunner = dependencies.statementRunner
    this.reconciliationOrchestrator = dependencies.reconciliationOrchestrator
  }

  async retire(photoId: string): Promise<GalleryAdminPreviewRetireResult> {
    if (!isCanonicalGalleryPhotoId(photoId)) return terminal('INPUT_INTEGRITY_FAILURE')
    let command: Readonly<RetirePreviewCommand>
    try {
      command = await this.commandFactory.createRetire(photoId)
    } catch (cause) {
      return terminal(factoryFailureOutcome(cause))
    }
    const snapshot = snapshotRetireCommand(command)
    if (snapshot === null || snapshot.photoId !== photoId) {
      return terminal('INPUT_INTEGRITY_FAILURE')
    }
    const expected = snapshot.expected
    const preview = expected.preview
    const history = expected.history
    let prepared: GalleryAdminPreviewRetirePreparedStatement
    try {
      prepared = this.statementRunner.prepare(GALLERY_ADMIN_PREVIEW_RETIRE_SQL, Object.freeze([
        snapshot.updatedAt, snapshot.photoId, preview.status, preview.version, expected.revision,
        preview.createdAt, preview.updatedAt, preview.attemptId, preview.objectKey,
        preview.claimedSourceSha256, preview.sourceSha256, preview.mimeType, preview.byteLength,
        preview.width, preview.height, preview.errorCode, preview.completedAt,
        preview.status, preview.status, history?.version ?? null, history?.attemptId ?? null,
        history?.exactObjectKey ?? null, history?.attemptStatus ?? null,
        history?.claimedSourceSha256 ?? null, history?.sourceSha256 ?? null,
        history?.putOutcome ?? null, history?.createdAt ?? null, history?.updatedAt ?? null,
        history?.completedAt ?? null,
      ]))
      if (prepared === null || typeof prepared !== 'object'
        || typeof prepared.dispatch !== 'function') return terminal('NOT_DISPATCHED')
    } catch {
      return terminal('NOT_DISPATCHED')
    }
    let dispatchOutcome: GalleryAdminPreviewRetireDispatchOutcome
    try {
      dispatchOutcome = parseDispatchOutcome(await prepared.dispatch())
    } catch {
      dispatchOutcome = 'OUTCOME_UNKNOWN'
    }
    let reconciliation: GalleryAdminPreviewReconciliationResult
    try {
      reconciliation = await this.reconciliationOrchestrator.reconcileRetire(snapshot)
    } catch {
      reconciliation = Object.freeze({ decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN' })
    }
    const safeReconciliation = snapshotReconciliation(reconciliation)
      ?? Object.freeze({ decision: 'DATA_INTEGRITY_FAILURE', safeRetry: 'FORBIDDEN' } as const)
    return Object.freeze({
      dispatchOutcome,
      reconciliation: safeReconciliation,
      mayContinueProcessing: safeReconciliation.decision === 'CONFIRMED_COMMITTED',
      safeRetry: 'FORBIDDEN',
      cleanupAllowed: false,
    })
  }
}

const PREVIEW_KEYS = [
  'photoId', 'photoStatus', 'status', 'version', 'attemptId', 'objectKey', 'mimeType',
  'byteLength', 'width', 'height', 'sourceSha256', 'claimedSourceSha256', 'errorCode',
  'createdAt', 'updatedAt', 'completedAt',
] as const
const HISTORY_KEYS = [
  'photoId', 'version', 'attemptId', 'exactObjectKey', 'attemptStatus', 'sourceSha256',
  'claimedSourceSha256', 'putOutcome', 'createdAt', 'updatedAt', 'completedAt',
] as const

function snapshotRetireCommand(value: unknown): Readonly<RetirePreviewCommand> | null {
  try {
    const command = exactRecord(value, ['photoId', 'expected', 'updatedAt'], ['expected'])
    if (command === null || !isCanonicalGalleryPhotoId(command.photoId)
      || !canonicalTimestamp(command.updatedAt)) return null
    const current = exactRecord(command.expected, ['revision', 'preview', 'history'], ['preview', 'history'])
    if (current === null) return null
    const preview = exactRecord(current.preview, PREVIEW_KEYS)
    const history = current.history === null ? null : exactRecord(current.history, HISTORY_KEYS)
    if (preview === null || (current.history !== null && history === null)) return null
    const expected = Object.freeze({
      revision: current.revision,
      preview: Object.freeze({ ...preview }),
      history: history === null ? null : Object.freeze({ ...history }),
    }) as unknown as GalleryAdminPreviewCurrentState
    const snapshot = Object.freeze({
      photoId: command.photoId,
      expected,
      updatedAt: command.updatedAt,
    }) as Readonly<RetirePreviewCommand>
    const compatibility = classifyRetirePreview(snapshot, Object.freeze({
      kind: 'READ_RESULT',
      result: Object.freeze({
        kind: 'FOUND',
        photoStatus: expected.preview.photoStatus as GalleryPhotoStatus,
        current: expected,
      }),
    }))
    return compatibility.decision === 'STILL_AMBIGUOUS'
      && compatibility.safeRetry === 'FORBIDDEN' ? snapshot : null
  } catch {
    return null
  }
}

function terminal(
  dispatchOutcome: 'NOT_DISPATCHED' | 'INPUT_INTEGRITY_FAILURE',
): GalleryAdminPreviewRetireResult {
  return Object.freeze({
    dispatchOutcome, reconciliation: null, mayContinueProcessing: false,
    safeRetry: 'FORBIDDEN', cleanupAllowed: false,
  })
}

function factoryFailureOutcome(cause: unknown): 'NOT_DISPATCHED' | 'INPUT_INTEGRITY_FAILURE' {
  try {
    if (cause instanceof GalleryAdminPreviewMutationCommandFactoryError) {
      return cause.kind === 'DATA_INTEGRITY_FAILURE' ? 'INPUT_INTEGRITY_FAILURE' : 'NOT_DISPATCHED'
    }
  } catch {
    return 'INPUT_INTEGRITY_FAILURE'
  }
  return 'INPUT_INTEGRITY_FAILURE'
}

function parseDispatchOutcome(value: unknown): GalleryAdminPreviewRetireDispatchOutcome {
  const record = exactRecord(value, ['changes'])
  if (record === null || !Number.isSafeInteger(record.changes)) return 'OUTCOME_UNKNOWN'
  if (record.changes === 1) return 'RESOLVED_ONE_ROW'
  if (record.changes === 0) return 'RESOLVED_ZERO_ROWS'
  return 'OUTCOME_UNKNOWN'
}

function snapshotReconciliation(value: unknown): GalleryAdminPreviewReconciliationResult | null {
  const record = exactRecord(value, ['decision', 'safeRetry'])
  if (record === null || !['CONFIRMED_COMMITTED', 'CONFIRMED_NOT_COMMITTED',
    'STILL_AMBIGUOUS', 'DATA_INTEGRITY_FAILURE'].includes(String(record.decision))
    || record.safeRetry !== 'FORBIDDEN') return null
  return Object.freeze({
    decision: record.decision,
    safeRetry: 'FORBIDDEN',
  }) as GalleryAdminPreviewReconciliationResult
}

function exactRecord(
  value: unknown,
  requiredKeys: readonly string[],
  objectKeys: readonly string[] = [],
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
      if (!objectKeys.includes(key) && field !== null
        && (typeof field === 'object' || typeof field === 'function' || typeof field === 'symbol')) {
        return null
      }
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
