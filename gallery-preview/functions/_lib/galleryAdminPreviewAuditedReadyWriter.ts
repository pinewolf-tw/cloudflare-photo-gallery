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
  type GalleryAdminPreviewPublicationCapability,
  type GalleryAdminPreviewPublicationRecord,
  type GalleryAdminPreviewSealedPublisher,
} from './galleryAdminPreviewSealedPublisher.ts'
import {
  isCanonicalGalleryAdminPreviewAttemptId,
  isCanonicalGalleryPhotoId,
} from './galleryAdminPreviewModel.ts'

export const GALLERY_ADMIN_PREVIEW_AUDITED_READY_RUNTIME_STATUS =
  'LOCAL_ONLY_NOT_AUTHORIZED_FOR_RUNTIME' as const

export const GALLERY_ADMIN_PREVIEW_AUDITED_READY_SQL = `
  UPDATE gallery_admin_preview_derivatives AS current
  SET status = 'READY',
      source_sha256 = ?,
      mime_type = 'image/webp',
      byte_length = ?,
      width = ?,
      height = ?,
      error_code = NULL,
      revision = revision + 1,
      updated_at = ?,
      completed_at = ?,
      last_audit_event_id = ?,
      last_actor_type = 'system',
      last_actor_id = NULL,
      last_request_id = ?,
      last_audit_action = 'preview.ready',
      last_mutation_id = ?
  WHERE current.photo_id = ?
    AND current.status = 'PROCESSING'
    AND current.version = 2
    AND current.revision = 1
    AND current.created_at = ?
    AND current.updated_at <= ?
    AND current.attempt_id = ?
    AND current.object_key = ?
    AND current.claimed_source_sha256 = ?
    AND current.source_sha256 IS NULL
    AND current.mime_type IS NULL
    AND current.byte_length IS NULL
    AND current.width IS NULL
    AND current.height IS NULL
    AND current.error_code IS NULL
    AND current.completed_at IS NULL
    AND EXISTS (
      SELECT 1 FROM gallery_photos AS photo
      WHERE photo.id = current.photo_id
        AND photo.status = 'pending'
        AND photo.original_sha256 = current.claimed_source_sha256
    )
    AND EXISTS (
      SELECT 1 FROM gallery_admin_preview_attempts AS history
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

export type GalleryAdminPreviewAuditedReadyDispatchOutcome =
  | 'NOT_DISPATCHED'
  | 'RESOLVED_ONE_ROW'
  | 'RESOLVED_ZERO_ROWS'
  | 'OUTCOME_UNKNOWN'
  | 'INPUT_INTEGRITY_FAILURE'

export interface GalleryAdminPreviewAuditedReadyResult {
  readonly dispatchOutcome: GalleryAdminPreviewAuditedReadyDispatchOutcome
  readonly reconciliation: GalleryAdminPreviewAuditReconciliationResult | null
  readonly confirmedCommitted: boolean
  readonly safeRetry: 'FORBIDDEN'
  readonly cleanupAllowed: false
}

export interface GalleryAdminPreviewAuditedReadyWriterDependencies {
  readonly database: D1Database
  readonly publisher: Pick<GalleryAdminPreviewSealedPublisher, 'verify' | 'read'>
  readonly now: () => unknown
  readonly createEventId: () => unknown
  readonly createMutationId: () => unknown
  readonly createRequestId: () => unknown
}

type TrustedDependencies = Readonly<GalleryAdminPreviewAuditedReadyWriterDependencies>

const CURRENT_FIELDS = [
  'photoId', 'status', 'attemptId', 'objectKey', 'claimedSourceSha256', 'sourceSha256',
  'version', 'revision', 'createdAt', 'updatedAt', 'lastAuditEventId', 'lastActorType',
  'lastActorId', 'lastRequestId', 'lastAuditAction', 'lastMutationId',
] as const

const HISTORY_FIELDS = [
  'photoId', 'attemptId', 'exactObjectKey', 'claimedSourceSha256', 'sourceSha256',
  'attemptStatus', 'version', 'createdAt', 'updatedAt', 'completedAt',
] as const

export class GalleryAdminPreviewAuditedReadyWriter {
  private readonly dependencies: TrustedDependencies | null
  private readonly operations = new WeakMap<object, Promise<GalleryAdminPreviewAuditedReadyResult>>()

  constructor(value: GalleryAdminPreviewAuditedReadyWriterDependencies) {
    this.dependencies = snapshotDependencies(value)
  }

  ready(capability: GalleryAdminPreviewPublicationCapability): Promise<GalleryAdminPreviewAuditedReadyResult> {
    if (capability === null || typeof capability !== 'object') {
      return Promise.resolve(terminal('INPUT_INTEGRITY_FAILURE'))
    }
    const existing = this.operations.get(capability)
    if (existing) return existing

    // Register the final promise before any injectable dependency can synchronously re-enter.
    const operation = Promise.resolve()
      .then(() => this.completeOnce(capability))
      .catch(() => terminal('INPUT_INTEGRITY_FAILURE'))
    this.operations.set(capability, operation)
    return operation
  }

  private async completeOnce(
    capability: GalleryAdminPreviewPublicationCapability,
  ): Promise<GalleryAdminPreviewAuditedReadyResult> {
    if (this.dependencies === null) return terminal('INPUT_INTEGRITY_FAILURE')
    try {
      if (!this.dependencies.publisher.verify(capability)) return terminal('INPUT_INTEGRITY_FAILURE')
    } catch {
      return terminal('INPUT_INTEGRITY_FAILURE')
    }
    const publication = readPublication(this.dependencies.publisher, capability)
    if (publication === null) return terminal('INPUT_INTEGRITY_FAILURE')
    const completedAt = trustedTimestamp(this.dependencies.now, publication.finalSession.claim.updatedAt)
    if (completedAt === null) return terminal('INPUT_INTEGRITY_FAILURE')
    const target = createTarget(this.dependencies, publication, completedAt)
    if (target === null) return terminal('INPUT_INTEGRITY_FAILURE')

    const reader = new GalleryAdminPreviewAuditReconciliationReader(this.dependencies.database)
    const probe = Object.freeze({ target, expectedCurrent: null, expectedHistory: null })
    const preEvidence = await read(reader, probe)
    const command = capturePreState(publication, target, preEvidence)
    if (command === null) return terminal('INPUT_INTEGRITY_FAILURE')
    const preDecision = reconcileGalleryAdminPreviewAudit(command, preEvidence)
    if (preDecision.outcome !== 'CONFIRMED_NOT_COMMITTED') return terminal('INPUT_INTEGRITY_FAILURE')

    let statement: D1PreparedStatement
    try {
      statement = this.dependencies.database.prepare(GALLERY_ADMIN_PREVIEW_AUDITED_READY_SQL).bind(
        publication.finalSession.source.originalSha256,
        publication.thumbnail.byteLength,
        publication.thumbnail.width,
        publication.thumbnail.height,
        completedAt,
        completedAt,
        target.eventId,
        target.requestId,
        target.mutationId,
        publication.photoId,
        publication.finalSession.claim.expectedCreatedAt,
        completedAt,
        publication.attemptId,
        publication.exactObjectKey,
        publication.finalSession.source.originalSha256,
        publication.finalSession.claim.updatedAt,
      )
    } catch {
      return terminal('NOT_DISPATCHED')
    }

    let dispatchOutcome: GalleryAdminPreviewAuditedReadyDispatchOutcome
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

function readPublication(
  publisher: Pick<GalleryAdminPreviewSealedPublisher, 'read'>,
  capability: GalleryAdminPreviewPublicationCapability,
): GalleryAdminPreviewPublicationRecord | null {
  try {
    return snapshotPublication(publisher.read(capability))
  } catch {
    return null
  }
}

function snapshotPublication(value: unknown): GalleryAdminPreviewPublicationRecord {
  const record = exactRecord(value, [
    'outcome', 'confirmationPath', 'effectConfirmed', 'photoId', 'version', 'revision',
    'attemptId', 'exactObjectKey', 'photographerName', 'thumbnailSha256', 'thumbnail', 'finalSession',
  ], ['thumbnail', 'finalSession'])
  const thumbnail = exactRecord(record.thumbnail, ['bytes', 'byteLength', 'mimeType', 'width', 'height'], ['bytes'])
  const session = exactRecord(record.finalSession, ['revision', 'source', 'claim'], ['source', 'claim'])
  const source = exactRecord(session.source, [
    'photoId', 'photoStatus', 'originalObjectKey', 'originalSha256', 'originalMimeType',
  ])
  const claim = exactRecord(session.claim, [
    'photoId', 'expectedCreatedAt', 'attemptId', 'exactObjectKey', 'claimedSourceSha256', 'updatedAt',
  ])
  if (record.outcome !== 'PUT_CONFIRMED' || record.effectConfirmed !== true
    || !['PUT_RESPONSE_AND_EXACT_READBACK', 'EXISTING_OBJECT_EXACT_READBACK',
      'AMBIGUOUS_PUT_EXACT_READBACK'].includes(String(record.confirmationPath))
    || !isCanonicalGalleryPhotoId(record.photoId) || record.version !== 2 || record.revision !== 1
    || !isCanonicalGalleryAdminPreviewAttemptId(record.attemptId)
    || record.exactObjectKey !== `admin-preview/${record.photoId}/v2/${record.attemptId}/preview.webp`
    || typeof record.thumbnailSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(record.thumbnailSha256)
    || !(thumbnail.bytes instanceof ArrayBuffer) || Object.getPrototypeOf(thumbnail.bytes) !== ArrayBuffer.prototype
    || !positiveInteger(thumbnail.byteLength) || thumbnail.byteLength !== thumbnail.bytes.byteLength
    || thumbnail.mimeType !== 'image/webp' || !positiveInteger(thumbnail.width)
    || !positiveInteger(thumbnail.height) || Math.max(thumbnail.width as number, thumbnail.height as number) > 480
    || session.revision !== 1 || source.photoId !== record.photoId || source.photoStatus !== 'pending'
    || typeof source.originalObjectKey !== 'string' || typeof source.originalSha256 !== 'string'
    || !/^[0-9a-f]{64}$/u.test(source.originalSha256)
    || !['image/jpeg', 'image/png', 'image/webp'].includes(String(source.originalMimeType))
    || claim.photoId !== record.photoId || claim.attemptId !== record.attemptId
    || claim.exactObjectKey !== record.exactObjectKey || claim.claimedSourceSha256 !== source.originalSha256
    || !canonicalTimestamp(claim.expectedCreatedAt) || !canonicalTimestamp(claim.updatedAt)
    || claim.updatedAt < claim.expectedCreatedAt) throw new TypeError()
  return Object.freeze({
    outcome: 'PUT_CONFIRMED' as const,
    confirmationPath: record.confirmationPath as GalleryAdminPreviewPublicationRecord['confirmationPath'],
    effectConfirmed: true as const,
    photoId: record.photoId as string,
    version: 2 as const,
    revision: 1 as const,
    attemptId: record.attemptId as string,
    exactObjectKey: record.exactObjectKey as string,
    photographerName: record.photographerName as string,
    thumbnailSha256: record.thumbnailSha256,
    thumbnail: Object.freeze({
      bytes: (thumbnail.bytes as ArrayBuffer).slice(0), byteLength: thumbnail.byteLength as number,
      mimeType: 'image/webp' as const, width: thumbnail.width as number, height: thumbnail.height as number,
    }),
    finalSession: Object.freeze({
      revision: 1 as const,
      source: Object.freeze({ ...source }) as GalleryAdminPreviewPublicationRecord['finalSession']['source'],
      claim: Object.freeze({ ...claim }) as GalleryAdminPreviewPublicationRecord['finalSession']['claim'],
    }),
  })
}

function createTarget(
  dependencies: TrustedDependencies,
  publication: GalleryAdminPreviewPublicationRecord,
  completedAt: string,
) {
  try {
    const parsed = parseGalleryAdminPreviewAuditDescriptor({
      eventId: dependencies.createEventId(), actorType: 'system', actorId: null,
      action: 'preview.ready', photoId: publication.photoId,
      requestId: dependencies.createRequestId(), mutationId: dependencies.createMutationId(),
      attemptId: publication.attemptId, beforeStatus: 'PROCESSING', afterStatus: 'READY',
      version: 2, revision: 2, occurredAt: completedAt,
    })
    return Object.freeze({
      eventId: parsed.eventId, actorType: 'system' as const, actorId: null,
      action: 'preview.ready' as const, photoId: parsed.photoId,
      requestId: parsed.requestId, mutationId: parsed.mutationId,
      attemptId: parsed.attemptId, beforeStatus: 'PROCESSING' as const,
      afterStatus: 'READY' as const, version: 2 as const, revision: 2 as const,
      occurredAt: parsed.occurredAt,
    })
  } catch {
    return null
  }
}

function capturePreState(
  publication: GalleryAdminPreviewPublicationRecord,
  target: object,
  evidence: unknown,
) {
  try {
    const outer = exactRecord(evidence, [
      'kind', 'current', 'history', 'targetAudit', 'latestAudit', 'mutationAudit', 'auditedChain',
    ], ['current', 'history', 'targetAudit', 'latestAudit', 'mutationAudit', 'auditedChain'])
    if (outer.kind !== 'READ_RESULT') return null
    const current = exactRecord(outer.current, CURRENT_FIELDS)
    const history = exactRecord(outer.history, HISTORY_FIELDS)
    const claim = publication.finalSession.claim
    const sourceSha = publication.finalSession.source.originalSha256
    if (current.photoId !== publication.photoId || current.status !== 'PROCESSING'
      || current.version !== 2 || current.revision !== 1
      || current.createdAt !== claim.expectedCreatedAt || current.attemptId !== publication.attemptId
      || current.objectKey !== publication.exactObjectKey || current.claimedSourceSha256 !== sourceSha
      || current.sourceSha256 !== null || current.updatedAt !== claim.updatedAt
      || history.photoId !== publication.photoId || history.version !== 2
      || history.attemptId !== publication.attemptId || history.exactObjectKey !== publication.exactObjectKey
      || history.attemptStatus !== 'PROCESSING' || history.claimedSourceSha256 !== sourceSha
      || history.sourceSha256 !== null || history.createdAt !== claim.updatedAt
      || history.updatedAt !== history.createdAt || history.completedAt !== null) return null
    return Object.freeze({
      target,
      expectedCurrent: Object.freeze(Object.fromEntries(CURRENT_FIELDS.map((field) => [field, current[field]]))),
      expectedHistory: Object.freeze(Object.fromEntries(HISTORY_FIELDS.map((field) => [field, history[field]]))),
    })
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
      'database', 'publisher', 'now', 'createEventId', 'createMutationId', 'createRequestId',
    ], ['database', 'publisher', 'now', 'createEventId', 'createMutationId', 'createRequestId'])
    if (record.database === null || typeof record.database !== 'object'
      || record.publisher === null || typeof record.publisher !== 'object'
      || typeof (record.publisher as GalleryAdminPreviewSealedPublisher).verify !== 'function'
      || typeof (record.publisher as GalleryAdminPreviewSealedPublisher).read !== 'function'
      || typeof record.now !== 'function' || typeof record.createEventId !== 'function'
      || typeof record.createMutationId !== 'function' || typeof record.createRequestId !== 'function') return null
    const publisher = record.publisher as GalleryAdminPreviewSealedPublisher
    return Object.freeze({
      database: record.database as D1Database,
      publisher: Object.freeze({ verify: publisher.verify.bind(publisher), read: publisher.read.bind(publisher) }),
      now: record.now as () => unknown,
      createEventId: record.createEventId as () => unknown,
      createMutationId: record.createMutationId as () => unknown,
      createRequestId: record.createRequestId as () => unknown,
    })
  } catch {
    return null
  }
}

function trustedTimestamp(now: () => unknown, floor: string): string | null {
  try {
    const value = now()
    return canonicalTimestamp(value) && value >= floor ? value : null
  } catch {
    return null
  }
}

function exactRecord(
  value: unknown,
  fields: readonly string[],
  objectFields: readonly string[] = [],
): Readonly<Record<string, any>> {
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
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return false
  const milliseconds = Date.parse(value)
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0
}

function parseDispatchOutcome(value: unknown): GalleryAdminPreviewAuditedReadyDispatchOutcome {
  try {
    if (value === null || typeof value !== 'object') return 'OUTCOME_UNKNOWN'
    const direct = Object.getOwnPropertyDescriptor(value, 'changes')
    if (direct && 'value' in direct) return classifyChanges(direct.value)
    const meta = Object.getOwnPropertyDescriptor(value, 'meta')
    if (!meta || !('value' in meta) || meta.value === null || typeof meta.value !== 'object') return 'OUTCOME_UNKNOWN'
    const changes = Object.getOwnPropertyDescriptor(meta.value, 'changes')
    return changes && 'value' in changes ? classifyChanges(changes.value) : 'OUTCOME_UNKNOWN'
  } catch {
    return 'OUTCOME_UNKNOWN'
  }
}

function classifyChanges(value: unknown): GalleryAdminPreviewAuditedReadyDispatchOutcome {
  if (value === 1) return 'RESOLVED_ONE_ROW'
  if (value === 0) return 'RESOLVED_ZERO_ROWS'
  return 'OUTCOME_UNKNOWN'
}

function terminal(
  dispatchOutcome: 'NOT_DISPATCHED' | 'INPUT_INTEGRITY_FAILURE',
): GalleryAdminPreviewAuditedReadyResult {
  return Object.freeze({ dispatchOutcome, reconciliation: null, confirmedCommitted: false,
    safeRetry: 'FORBIDDEN' as const, cleanupAllowed: false as const })
}
