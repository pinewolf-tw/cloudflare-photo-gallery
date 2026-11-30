import { parseGalleryAdminPreviewAuditDescriptor } from './galleryAdminPreviewAuditContract.ts'
import {
  reconcileGalleryAdminPreviewAudit,
  type GalleryAdminPreviewAuditReconciliationResult,
} from './galleryAdminPreviewAuditReconciliationContract.ts'
import {
  GalleryAdminPreviewAuditReconciliationReader,
  type GalleryAdminPreviewAuditReadResult,
} from './galleryAdminPreviewAuditReconciliationReader.ts'
import {
  type GalleryAdminPreviewMutationCommandFactory,
} from './galleryAdminPreviewMutationCommandFactory.ts'
import {
  isCanonicalGalleryAdminPreviewAttemptId,
  isCanonicalGalleryPhotoId,
} from './galleryAdminPreviewModel.ts'

export const GALLERY_ADMIN_PREVIEW_AUDITED_CLAIM_RUNTIME_STATUS =
  'LOCAL_ONLY_NOT_AUTHORIZED_FOR_RUNTIME' as const

export const GALLERY_ADMIN_PREVIEW_AUDITED_CLAIM_SQL = `
  UPDATE gallery_admin_preview_derivatives AS current
  SET status = 'PROCESSING',
      version = 2,
      attempt_id = ?,
      object_key = ?,
      claimed_source_sha256 = ?,
      revision = revision + 1,
      updated_at = ?,
      last_audit_event_id = ?,
      last_actor_type = 'system',
      last_actor_id = NULL,
      last_request_id = ?,
      last_audit_action = 'preview.processing_claimed',
      last_mutation_id = ?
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

export type GalleryAdminPreviewAuditedClaimDispatchOutcome =
  | 'NOT_DISPATCHED'
  | 'RESOLVED_ONE_ROW'
  | 'RESOLVED_ZERO_ROWS'
  | 'OUTCOME_UNKNOWN'
  | 'INPUT_INTEGRITY_FAILURE'

export interface GalleryAdminPreviewAuditedClaimResult {
  readonly dispatchOutcome: GalleryAdminPreviewAuditedClaimDispatchOutcome
  readonly reconciliation: GalleryAdminPreviewAuditReconciliationResult | null
  readonly confirmedCommitted: boolean
  readonly safeRetry: 'FORBIDDEN'
  readonly cleanupAllowed: false
}

export interface GalleryAdminPreviewAuditedClaimWriterDependencies {
  readonly database: D1Database
  readonly commandFactory: GalleryAdminPreviewMutationCommandFactory
  readonly createEventId: () => unknown
  readonly createMutationId: () => unknown
  readonly createRequestId: () => unknown
}

type TrustedDependencies = Readonly<GalleryAdminPreviewAuditedClaimWriterDependencies>

const CURRENT_FIELDS = [
  'photoId', 'status', 'attemptId', 'objectKey', 'claimedSourceSha256', 'sourceSha256',
  'version', 'revision', 'createdAt', 'updatedAt', 'lastAuditEventId', 'lastActorType',
  'lastActorId', 'lastRequestId', 'lastAuditAction', 'lastMutationId',
] as const

export class GalleryAdminPreviewAuditedClaimWriter {
  private readonly dependencies: TrustedDependencies | null

  constructor(value: GalleryAdminPreviewAuditedClaimWriterDependencies) {
    this.dependencies = snapshotDependencies(value)
  }

  async claim(photoId: string): Promise<GalleryAdminPreviewAuditedClaimResult> {
    if (this.dependencies === null || !isCanonicalGalleryPhotoId(photoId)) {
      return terminal('INPUT_INTEGRITY_FAILURE')
    }

    const claim = await createClaimCommand(this.dependencies.commandFactory, photoId)
    if (claim === null) return terminal('INPUT_INTEGRITY_FAILURE')
    const target = createTarget(this.dependencies, claim)
    if (target === null) return terminal('INPUT_INTEGRITY_FAILURE')

    const reader = new GalleryAdminPreviewAuditReconciliationReader(this.dependencies.database)
    const probe = Object.freeze({ target, expectedCurrent: null, expectedHistory: null })
    const preEvidence = await read(reader, probe)
    const command = capturePreState(claim, target, preEvidence)
    if (command === null) return terminal('INPUT_INTEGRITY_FAILURE')
    const preDecision = reconcileGalleryAdminPreviewAudit(command, preEvidence)
    if (preDecision.outcome !== 'CONFIRMED_NOT_COMMITTED') {
      return terminal('INPUT_INTEGRITY_FAILURE')
    }

    let statement: D1PreparedStatement
    try {
      statement = this.dependencies.database.prepare(GALLERY_ADMIN_PREVIEW_AUDITED_CLAIM_SQL)
        .bind(
          claim.attemptId,
          claim.exactObjectKey,
          claim.claimedSourceSha256,
          claim.updatedAt,
          target.eventId,
          target.requestId,
          target.mutationId,
          claim.photoId,
          claim.expectedCreatedAt,
          claim.updatedAt,
          claim.claimedSourceSha256,
        )
    } catch {
      return terminal('NOT_DISPATCHED')
    }

    let dispatchOutcome: GalleryAdminPreviewAuditedClaimDispatchOutcome
    try {
      dispatchOutcome = parseDispatchOutcome(await statement.run())
    } catch {
      dispatchOutcome = 'OUTCOME_UNKNOWN'
    }

    const postEvidence = await read(reader, command)
    const reconciliation = reconcileGalleryAdminPreviewAudit(command, postEvidence)
    return Object.freeze({
      dispatchOutcome,
      reconciliation,
      confirmedCommitted: reconciliation.outcome === 'CONFIRMED_COMMITTED',
      safeRetry: 'FORBIDDEN' as const,
      cleanupAllowed: false as const,
    })
  }
}

interface ClaimSnapshot {
  readonly photoId: string
  readonly expectedCreatedAt: string
  readonly attemptId: string
  readonly exactObjectKey: string
  readonly claimedSourceSha256: string
  readonly updatedAt: string
}

async function createClaimCommand(
  factory: GalleryAdminPreviewMutationCommandFactory,
  photoId: string,
): Promise<Readonly<ClaimSnapshot> | null> {
  try {
    const value = await factory.createClaim(photoId)
    const record = exactRecord(value, [
      'photoId', 'expectedCreatedAt', 'attemptId', 'exactObjectKey',
      'claimedSourceSha256', 'updatedAt',
    ])
    if (record.photoId !== photoId || !canonicalTimestamp(record.expectedCreatedAt)
      || !canonicalTimestamp(record.updatedAt) || record.updatedAt < record.expectedCreatedAt
      || !isCanonicalGalleryAdminPreviewAttemptId(record.attemptId)
      || typeof record.claimedSourceSha256 !== 'string'
      || !/^[0-9a-f]{64}$/u.test(record.claimedSourceSha256)
      || record.exactObjectKey
        !== `admin-preview/${photoId}/v2/${record.attemptId}/preview.webp`) return null
    return Object.freeze({
      photoId,
      expectedCreatedAt: record.expectedCreatedAt,
      attemptId: record.attemptId,
      exactObjectKey: record.exactObjectKey,
      claimedSourceSha256: record.claimedSourceSha256,
      updatedAt: record.updatedAt,
    }) as Readonly<ClaimSnapshot>
  } catch {
    return null
  }
}

function createTarget(dependencies: TrustedDependencies, claim: Readonly<ClaimSnapshot>) {
  try {
    const eventId = dependencies.createEventId()
    const mutationId = dependencies.createMutationId()
    const requestId = dependencies.createRequestId()
    const parsed = parseGalleryAdminPreviewAuditDescriptor({
      eventId,
      actorType: 'system',
      actorId: null,
      action: 'preview.processing_claimed',
      photoId: claim.photoId,
      requestId,
      mutationId,
      attemptId: claim.attemptId,
      beforeStatus: 'PENDING',
      afterStatus: 'PROCESSING',
      version: 2,
      revision: 1,
      occurredAt: claim.updatedAt,
    })
    return Object.freeze({
      eventId: parsed.eventId,
      actorType: 'system' as const,
      actorId: null,
      action: 'preview.processing_claimed' as const,
      photoId: parsed.photoId,
      requestId: parsed.requestId,
      mutationId: parsed.mutationId,
      attemptId: parsed.attemptId,
      beforeStatus: 'PENDING' as const,
      afterStatus: 'PROCESSING' as const,
      version: 2 as const,
      revision: 1 as const,
      occurredAt: parsed.occurredAt,
    })
  } catch {
    return null
  }
}

function capturePreState(claim: Readonly<ClaimSnapshot>, target: object, evidence: unknown) {
  try {
    const outer = exactRecord(evidence, [
      'kind', 'current', 'history', 'targetAudit', 'latestAudit', 'mutationAudit', 'auditedChain',
    ], ['current', 'history', 'targetAudit', 'latestAudit', 'mutationAudit', 'auditedChain'])
    if (outer.kind !== 'READ_RESULT' || outer.history !== null) return null
    const current = exactRecord(outer.current, CURRENT_FIELDS)
    if (current.photoId !== claim.photoId || current.status !== 'PENDING'
      || current.version !== 1 || current.revision !== 0
      || current.createdAt !== claim.expectedCreatedAt
      || !canonicalTimestamp(current.updatedAt) || current.updatedAt > claim.updatedAt
      || current.attemptId !== null || current.objectKey !== null
      || current.claimedSourceSha256 !== null || current.sourceSha256 !== null) return null
    const expectedCurrent = Object.freeze(Object.fromEntries(
      CURRENT_FIELDS.map((field) => [field, current[field]]),
    ))
    return Object.freeze({ target, expectedCurrent, expectedHistory: null })
  } catch {
    return null
  }
}

async function read(
  reader: GalleryAdminPreviewAuditReconciliationReader,
  command: unknown,
): Promise<GalleryAdminPreviewAuditReadResult> {
  try {
    return await reader.read(command)
  } catch {
    return Object.freeze({ kind: 'READ_UNAVAILABLE' as const })
  }
}

function snapshotDependencies(value: unknown): TrustedDependencies | null {
  try {
    const record = exactRecord(value, [
      'database', 'commandFactory', 'createEventId', 'createMutationId', 'createRequestId',
    ], ['database', 'commandFactory', 'createEventId', 'createMutationId', 'createRequestId'])
    if (record.database === null || typeof record.database !== 'object'
      || record.commandFactory === null || typeof record.commandFactory !== 'object'
      || typeof (record.commandFactory as { createClaim?: unknown }).createClaim !== 'function'
      || typeof record.createEventId !== 'function' || typeof record.createMutationId !== 'function'
      || typeof record.createRequestId !== 'function') return null
    return Object.freeze({
      database: record.database as D1Database,
      commandFactory: record.commandFactory as GalleryAdminPreviewMutationCommandFactory,
      createEventId: record.createEventId as () => unknown,
      createMutationId: record.createMutationId as () => unknown,
      createRequestId: record.createRequestId as () => unknown,
    })
  } catch {
    return null
  }
}

function exactRecord(
  value: unknown,
  fields: readonly string[],
  objectFields: readonly string[] = [],
): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError()
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError()
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const keys = Reflect.ownKeys(descriptors)
  if (keys.length !== fields.length || keys.some((key) => typeof key !== 'string')
    || fields.some((field) => !keys.includes(field))) throw new TypeError()
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const field of fields) {
    const descriptor = descriptors[field]
    if (!descriptor || descriptor.enumerable !== true || !('value' in descriptor)) throw new TypeError()
    if (!objectFields.includes(field) && descriptor.value !== null
      && (typeof descriptor.value === 'object' || typeof descriptor.value === 'function'
        || typeof descriptor.value === 'symbol')) throw new TypeError()
    result[field] = descriptor.value
  }
  return Object.freeze(result)
}

function canonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return false
  const milliseconds = Date.parse(value)
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value
}

function parseDispatchOutcome(value: unknown): GalleryAdminPreviewAuditedClaimDispatchOutcome {
  try {
    if (value === null || typeof value !== 'object') return 'OUTCOME_UNKNOWN'
    const direct = Object.getOwnPropertyDescriptor(value, 'changes')
    if (direct && 'value' in direct) return classifyChanges(direct.value)
    const meta = Object.getOwnPropertyDescriptor(value, 'meta')
    if (!meta || !('value' in meta) || meta.value === null || typeof meta.value !== 'object') {
      return 'OUTCOME_UNKNOWN'
    }
    const changes = Object.getOwnPropertyDescriptor(meta.value, 'changes')
    return changes && 'value' in changes ? classifyChanges(changes.value) : 'OUTCOME_UNKNOWN'
  } catch {
    return 'OUTCOME_UNKNOWN'
  }
}

function classifyChanges(value: unknown): GalleryAdminPreviewAuditedClaimDispatchOutcome {
  if (value === 1) return 'RESOLVED_ONE_ROW'
  if (value === 0) return 'RESOLVED_ZERO_ROWS'
  return 'OUTCOME_UNKNOWN'
}

function terminal(
  dispatchOutcome: 'NOT_DISPATCHED' | 'INPUT_INTEGRITY_FAILURE',
): GalleryAdminPreviewAuditedClaimResult {
  return Object.freeze({
    dispatchOutcome,
    reconciliation: null,
    confirmedCommitted: false,
    safeRetry: 'FORBIDDEN' as const,
    cleanupAllowed: false as const,
  })
}
