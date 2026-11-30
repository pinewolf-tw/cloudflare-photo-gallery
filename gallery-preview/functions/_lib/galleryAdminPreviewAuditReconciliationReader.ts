import {
  parseGalleryAdminPreviewAuditDescriptor,
  type GalleryAdminPreviewAuditDescriptor,
} from './galleryAdminPreviewAuditContract.ts'
import {
  isCanonicalGalleryAdminPreviewAttemptId,
  isCanonicalGalleryPhotoId,
} from './galleryAdminPreviewModel.ts'

export type GalleryAdminPreviewAuditReadResult =
  | Readonly<{ kind: 'READ_RESULT'; current: object | null; history: object | null;
      targetAudit: AuditLookup; latestAudit: AuditLookup; mutationAudit: AuditLookup;
      auditedChain: readonly object[] }>
  | Readonly<{ kind: 'READ_UNAVAILABLE' }>
  | Readonly<{ kind: 'DATA_INTEGRITY_FAILURE' }>

type AuditLookup = Readonly<{ kind: 'NOT_FOUND' } | { kind: 'FOUND'; value: object }>
type Row = Record<string, unknown>
type AuditCandidate = Readonly<{ row: object; descriptor: GalleryAdminPreviewAuditDescriptor }>

export const GALLERY_ADMIN_PREVIEW_AUDIT_RECONCILIATION_SQL = `
WITH
input(photo_id, target_event_id, target_mutation_id) AS (VALUES (?1, ?2, ?3)),
photo_rows AS (
  SELECT photo.id, photo.status FROM gallery_photos AS photo, input WHERE photo.id = input.photo_id
),
current_rows AS (
  SELECT current.photo_id, current.version, current.status, current.attempt_id, current.object_key,
    current.source_sha256, current.claimed_source_sha256, current.revision, current.created_at,
    current.updated_at, current.last_audit_event_id, current.last_actor_type, current.last_actor_id,
    current.last_request_id, current.last_audit_action, current.last_mutation_id
  FROM gallery_admin_preview_derivatives AS current, input
  WHERE current.photo_id = input.photo_id
),
history_rows AS (
  SELECT history.photo_id, history.version, history.attempt_id, history.exact_object_key,
    history.attempt_status, history.source_sha256, history.claimed_source_sha256,
    history.created_at, history.updated_at, history.completed_at
  FROM gallery_admin_preview_attempts AS history
  INNER JOIN current_rows AS current
    ON history.photo_id = current.photo_id AND history.version = current.version
   AND history.attempt_id = current.attempt_id AND history.exact_object_key = current.object_key
),
target_rows AS (
  SELECT audit.id, audit.actor_type, audit.actor_id, audit.action, audit.photo_id,
    audit.request_id, audit.idempotency_key, audit.details_json, audit.created_at
  FROM gallery_audit_log AS audit, input WHERE audit.id = input.target_event_id
),
latest_rows AS (
  SELECT audit.id, audit.actor_type, audit.actor_id, audit.action, audit.photo_id,
    audit.request_id, audit.idempotency_key, audit.details_json, audit.created_at
  FROM gallery_audit_log AS audit
  INNER JOIN current_rows AS current ON audit.id = current.last_audit_event_id
),
mutation_rows AS (
  SELECT audit.id, audit.actor_type, audit.actor_id, audit.action, audit.photo_id,
    audit.request_id, audit.idempotency_key, audit.details_json, audit.created_at
  FROM gallery_audit_log AS audit, input
  WHERE audit.idempotency_key = input.target_mutation_id
),
chain_rows AS (
  SELECT audit.id, audit.actor_type, audit.actor_id, audit.action, audit.photo_id,
    audit.request_id, audit.idempotency_key, audit.details_json, audit.created_at
  FROM gallery_audit_log AS audit, input
  WHERE audit.photo_id = input.photo_id AND audit.action LIKE 'preview.%'
),
ordered_chain AS (
  SELECT id, actor_type, actor_id, action, photo_id, request_id, idempotency_key,
    details_json, created_at FROM chain_rows
  ORDER BY json_extract(details_json, '$.revision'), created_at, id
)
SELECT
  (SELECT count(*) FROM photo_rows) AS photo_count,
  (SELECT json_group_array(json_object('photoId', id, 'status', status)) FROM photo_rows) AS photo_json,
  (SELECT count(*) FROM current_rows) AS current_count,
  (SELECT json_group_array(json_object(
    'photoId', photo_id, 'status', status, 'attemptId', attempt_id, 'objectKey', object_key,
    'claimedSourceSha256', claimed_source_sha256, 'sourceSha256', source_sha256,
    'version', version, 'revision', revision, 'createdAt', created_at, 'updatedAt', updated_at,
    'lastAuditEventId', last_audit_event_id, 'lastActorType', last_actor_type,
    'lastActorId', last_actor_id, 'lastRequestId', last_request_id,
    'lastAuditAction', last_audit_action, 'lastMutationId', last_mutation_id
  )) FROM current_rows) AS current_json,
  (SELECT count(*) FROM history_rows) AS history_count,
  (SELECT json_group_array(json_object(
    'photoId', photo_id, 'attemptId', attempt_id, 'exactObjectKey', exact_object_key,
    'claimedSourceSha256', claimed_source_sha256, 'sourceSha256', source_sha256,
    'attemptStatus', attempt_status, 'version', version, 'createdAt', created_at,
    'updatedAt', updated_at, 'completedAt', completed_at
  )) FROM history_rows) AS history_json,
  (SELECT count(*) FROM target_rows) AS target_count,
  (SELECT json_group_array(json_object(
    'eventId', id, 'actorType', actor_type, 'actorId', actor_id, 'action', action,
    'photoId', photo_id, 'requestId', request_id, 'mutationId', idempotency_key,
    'detailsJson', details_json, 'createdAt', created_at
  )) FROM target_rows) AS target_json,
  (SELECT count(*) FROM latest_rows) AS latest_count,
  (SELECT json_group_array(json_object(
    'eventId', id, 'actorType', actor_type, 'actorId', actor_id, 'action', action,
    'photoId', photo_id, 'requestId', request_id, 'mutationId', idempotency_key,
    'detailsJson', details_json, 'createdAt', created_at
  )) FROM latest_rows) AS latest_json,
  (SELECT count(*) FROM mutation_rows) AS mutation_count,
  (SELECT json_group_array(json_object(
    'eventId', id, 'actorType', actor_type, 'actorId', actor_id, 'action', action,
    'photoId', photo_id, 'requestId', request_id, 'mutationId', idempotency_key,
    'detailsJson', details_json, 'createdAt', created_at
  )) FROM mutation_rows) AS mutation_json,
  (SELECT count(*) FROM ordered_chain) AS chain_count,
  (SELECT json_group_array(json_object(
    'eventId', id, 'actorType', actor_type, 'actorId', actor_id, 'action', action,
    'photoId', photo_id, 'requestId', request_id, 'mutationId', idempotency_key,
    'detailsJson', details_json, 'createdAt', created_at
  )) FROM ordered_chain) AS chain_json
`

const RESULT_FIELDS = [
  'photo_count', 'photo_json', 'current_count', 'current_json', 'history_count', 'history_json',
  'target_count', 'target_json', 'latest_count', 'latest_json', 'mutation_count', 'mutation_json',
  'chain_count', 'chain_json',
] as const
const CURRENT_FIELDS = ['photoId', 'status', 'attemptId', 'objectKey', 'claimedSourceSha256',
  'sourceSha256', 'version', 'revision', 'createdAt', 'updatedAt', 'lastAuditEventId',
  'lastActorType', 'lastActorId', 'lastRequestId', 'lastAuditAction', 'lastMutationId'] as const
const HISTORY_FIELDS = ['photoId', 'attemptId', 'exactObjectKey', 'claimedSourceSha256',
  'sourceSha256', 'attemptStatus', 'version', 'createdAt', 'updatedAt', 'completedAt'] as const
const AUDIT_FIELDS = ['eventId', 'actorType', 'actorId', 'action', 'photoId', 'requestId',
  'mutationId', 'detailsJson', 'createdAt'] as const

export class GalleryAdminPreviewAuditReconciliationReader {
  private readonly database: D1Database

  constructor(database: D1Database) {
    this.database = database
  }

  async read(commandValue: unknown): Promise<GalleryAdminPreviewAuditReadResult> {
    let identity: Readonly<{ photoId: string; eventId: string; mutationId: string }>
    try {
      identity = commandIdentity(commandValue)
    } catch {
      return INTEGRITY_FAILURE
    }
    let row: Row | null
    try {
      row = await this.database.prepare(GALLERY_ADMIN_PREVIEW_AUDIT_RECONCILIATION_SQL)
        .bind(identity.photoId, identity.eventId, identity.mutationId).first<Row>()
    } catch {
      return READ_UNAVAILABLE
    }
    try {
      if (row === null) throw new TypeError()
      return parseResult(row, identity)
    } catch {
      return INTEGRITY_FAILURE
    }
  }
}

const READ_UNAVAILABLE = Object.freeze({ kind: 'READ_UNAVAILABLE' } as const)
const INTEGRITY_FAILURE = Object.freeze({ kind: 'DATA_INTEGRITY_FAILURE' } as const)

function commandIdentity(value: unknown): Readonly<{ photoId: string; eventId: string; mutationId: string }> {
  const command = exactRecord(value, ['target', 'expectedCurrent', 'expectedHistory'])
  const target = parseGalleryAdminPreviewAuditDescriptor(command.target)
  if (!isCanonicalGalleryPhotoId(target.photoId)) throw new TypeError()
  return Object.freeze({ photoId: target.photoId, eventId: target.eventId, mutationId: target.mutationId })
}

function parseResult(
  value: unknown,
  identity: Readonly<{ photoId: string; eventId: string; mutationId: string }>,
): GalleryAdminPreviewAuditReadResult {
  const row = exactRecord(value, RESULT_FIELDS)
  const photo = singleton(row.photo_count, row.photo_json, ['photoId', 'status'])
  if (photo !== null && (photo.photoId !== identity.photoId || typeof photo.status !== 'string')) throw new TypeError()
  const current = singleton(row.current_count, row.current_json, CURRENT_FIELDS)
  const history = singleton(row.history_count, row.history_json, HISTORY_FIELDS)
  if (current !== null) validateCurrent(current)
  if (history !== null) validateHistory(history)
  if (current !== null && history !== null) validateMatchingHistory(current, history)
  const targetAudit = lookup(row.target_count, row.target_json)
  const latestAudit = lookup(row.latest_count, row.latest_json)
  const mutationAudit = lookup(row.mutation_count, row.mutation_json)
  const chain = jsonArray(row.chain_json)
  if (count(row.chain_count) !== chain.length) throw new TypeError()
  const candidates = chain.map((item) => auditCandidate(item))
  validateCandidateSet(candidates, identity, current, targetAudit, latestAudit, mutationAudit)
  const auditedChain = Object.freeze(selectAuditedChain(candidates, targetAudit, latestAudit))
  return Object.freeze({
    kind: 'READ_RESULT' as const,
    current: current === null ? null : Object.freeze({ ...current }),
    history: history === null ? null : Object.freeze({ ...history }),
    targetAudit,
    latestAudit,
    mutationAudit,
    auditedChain,
  })
}

function selectAuditedChain(
  candidates: readonly AuditCandidate[],
  targetAudit: AuditLookup,
  latestAudit: AuditLookup,
): object[] {
  if (targetAudit.kind === 'NOT_FOUND' || latestAudit.kind === 'NOT_FOUND') return []
  const targetRevision = auditRevision(targetAudit.value)
  const latestRevision = auditRevision(latestAudit.value)
  if (latestRevision < targetRevision) throw new TypeError()
  return candidates.filter((candidate) => {
    const revision = candidate.descriptor.revision
    return revision >= targetRevision && revision <= latestRevision
  }).map((candidate) => candidate.row)
}

function validateCandidateSet(
  candidates: readonly AuditCandidate[],
  identity: Readonly<{ photoId: string; eventId: string; mutationId: string }>,
  current: Row | null,
  targetAudit: AuditLookup,
  latestAudit: AuditLookup,
  mutationAudit: AuditLookup,
): void {
  const eventIds = new Set<string>()
  const mutationIds = new Set<string>()
  const revisions = new Set<number>()
  for (const candidate of candidates) {
    const audit = candidate.descriptor
    if (audit.photoId !== identity.photoId || eventIds.has(audit.eventId)
      || mutationIds.has(audit.mutationId) || revisions.has(audit.revision)) throw new TypeError()
    eventIds.add(audit.eventId)
    mutationIds.add(audit.mutationId)
    revisions.add(audit.revision)
  }
  const ordered = [...candidates].sort((left, right) => left.descriptor.revision - right.descriptor.revision)
  if (ordered.length > 0) {
    const first = ordered[0].descriptor
    if (!((first.action === 'preview.initialized' && first.revision === 0)
      || (first.revision === 1 && first.beforeStatus === 'PENDING'))) throw new TypeError()
    for (let index = 1; index < ordered.length; index += 1) {
      const previous = ordered[index - 1].descriptor
      const next = ordered[index].descriptor
      if (next.revision !== previous.revision + 1 || next.beforeStatus !== previous.afterStatus
        || next.occurredAt < previous.occurredAt || !legalCandidateTransition(previous, next)) throw new TypeError()
    }
  }
  if (candidates.length > 0 && (current === null || current.lastAuditEventId === null
    || latestAudit.kind === 'NOT_FOUND')) throw new TypeError()
  if (latestAudit.kind === 'FOUND') {
    const latest = auditCandidate(latestAudit.value).descriptor
    const final = ordered.at(-1)?.descriptor
    if (final === undefined || !sameAuditIdentity(final, latest) || current === null
      || !latestMatchesCurrentFencing(latest, current)
      || !latestMatchesCurrentStateOrStale(latest, current)) throw new TypeError()
  }
  if (targetAudit.kind === 'FOUND') {
    const target = auditCandidate(targetAudit.value).descriptor
    if (target.eventId !== identity.eventId || target.mutationId !== identity.mutationId
      || !ordered.some((candidate) => sameAuditIdentity(candidate.descriptor, target))) throw new TypeError()
  }
  if (mutationAudit.kind === 'FOUND') {
    const mutation = auditCandidate(mutationAudit.value).descriptor
    if (targetAudit.kind === 'NOT_FOUND'
      || !sameAuditIdentity(auditCandidate(targetAudit.value).descriptor, mutation)) throw new TypeError()
  }
}

function latestMatchesCurrentFencing(audit: GalleryAdminPreviewAuditDescriptor, current: Row): boolean {
  return current.lastAuditEventId === audit.eventId && current.lastActorType === audit.actorType
    && current.lastActorId === audit.actorId && current.lastRequestId === audit.requestId
    && current.lastAuditAction === audit.action && current.lastMutationId === audit.mutationId
}

function latestMatchesCurrentStateOrStale(audit: GalleryAdminPreviewAuditDescriptor, current: Row): boolean {
  if (audit.afterStatus === current.status && audit.attemptId === current.attemptId
    && audit.version === current.version && audit.revision === current.revision
    && audit.occurredAt === current.updatedAt) return true
  if (typeof current.updatedAt !== 'string' || typeof current.revision !== 'number'
    || current.updatedAt <= audit.occurredAt || current.revision <= audit.revision) return false
  if (audit.afterStatus === 'PENDING') return current.revision > 0
  if (audit.afterStatus === 'PROCESSING') {
    return audit.attemptId === current.attemptId && ['READY', 'FAILED', 'RETIRED'].includes(String(current.status))
  }
  return ['READY', 'FAILED'].includes(audit.afterStatus)
    && current.status === 'RETIRED' && audit.attemptId === current.attemptId
}

function legalCandidateTransition(
  previous: GalleryAdminPreviewAuditDescriptor,
  next: GalleryAdminPreviewAuditDescriptor,
): boolean {
  if (previous.afterStatus === 'PENDING') {
    return next.action === 'preview.processing_claimed' || (next.action === 'preview.retired'
      && next.version === 1 && next.attemptId === null)
  }
  if (previous.afterStatus === 'PROCESSING') {
    return next.version === previous.version && next.attemptId === previous.attemptId
      && ['preview.processing_failed', 'preview.ready', 'preview.retired'].includes(next.action)
  }
  return ['READY', 'FAILED'].includes(previous.afterStatus) && next.action === 'preview.retired'
    && next.version === previous.version && next.attemptId === previous.attemptId
}

function sameAuditIdentity(
  left: GalleryAdminPreviewAuditDescriptor,
  right: GalleryAdminPreviewAuditDescriptor,
): boolean {
  return left.eventId === right.eventId && left.mutationId === right.mutationId
    && left.action === right.action && left.photoId === right.photoId && left.requestId === right.requestId
    && left.actorType === right.actorType && left.actorId === right.actorId
    && left.attemptId === right.attemptId && left.beforeStatus === right.beforeStatus
    && left.afterStatus === right.afterStatus && left.version === right.version
    && left.revision === right.revision && left.occurredAt === right.occurredAt
}

function auditRevision(value: object): number {
  const row = exactRecord(value, AUDIT_FIELDS)
  if (typeof row.detailsJson !== 'string') throw new TypeError()
  const details = exactRecord(JSON.parse(row.detailsJson) as unknown,
    ['attemptId', 'beforeStatus', 'afterStatus', 'version', 'revision', 'mutationId'])
  if (!integer(details.revision, 0)) throw new TypeError()
  return details.revision
}

function lookup(countValue: unknown, jsonValue: unknown): AuditLookup {
  const value = singleton(countValue, jsonValue, AUDIT_FIELDS)
  return value === null
    ? Object.freeze({ kind: 'NOT_FOUND' as const })
    : Object.freeze({ kind: 'FOUND' as const, value: auditRow(value) })
}

function auditRow(value: unknown): object {
  return auditCandidate(value).row
}

function auditCandidate(value: unknown): AuditCandidate {
  const row = exactRecord(value, AUDIT_FIELDS)
  if (typeof row.detailsJson !== 'string') throw new TypeError()
  const details = JSON.parse(row.detailsJson) as unknown
  const parsed = exactRecord(details, ['attemptId', 'beforeStatus', 'afterStatus', 'version', 'revision', 'mutationId'])
  const descriptor: GalleryAdminPreviewAuditDescriptor = parseGalleryAdminPreviewAuditDescriptor({
    eventId: row.eventId, actorType: row.actorType, actorId: row.actorId, action: row.action,
    photoId: row.photoId, requestId: row.requestId, mutationId: row.mutationId,
    attemptId: parsed.attemptId, beforeStatus: parsed.beforeStatus, afterStatus: parsed.afterStatus,
    version: parsed.version, revision: parsed.revision, occurredAt: row.createdAt,
  })
  if (parsed.mutationId !== descriptor.mutationId) throw new TypeError()
  return Object.freeze({ row: Object.freeze({ ...row }), descriptor })
}

function singleton(countValue: unknown, jsonValue: unknown, fields: readonly string[]): Row | null {
  const cardinality = count(countValue)
  if (cardinality > 1) throw new TypeError()
  const values = jsonArray(jsonValue)
  if (values.length !== cardinality) throw new TypeError()
  return cardinality === 0 ? null : exactRecord(values[0], fields)
}

function jsonArray(value: unknown): unknown[] {
  if (typeof value !== 'string') throw new TypeError()
  const parsed = JSON.parse(value) as unknown
  if (!Array.isArray(parsed)) throw new TypeError()
  return parsed
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new TypeError()
  return value
}

function validateCurrent(value: Row): void {
  if (typeof value.photoId !== 'string' || !isCanonicalGalleryPhotoId(value.photoId)
    || !previewStatus(value.status) || !nullableAttempt(value.attemptId)
    || !nullableString(value.objectKey) || !nullableSha(value.claimedSourceSha256)
    || !nullableSha(value.sourceSha256) || !integer(value.version, 1)
    || !integer(value.revision, 0) || !timestamp(value.createdAt) || !timestamp(value.updatedAt)
    || value.updatedAt < value.createdAt) throw new TypeError()
  const fencing = [value.lastAuditEventId, value.lastActorType, value.lastActorId,
    value.lastRequestId, value.lastAuditAction, value.lastMutationId]
  const allNull = fencing.every((field) => field === null)
  const complete = typeof value.lastAuditEventId === 'string' && /^audit_[0-9a-f-]{36}$/u.test(value.lastAuditEventId)
    && (value.lastActorType === 'system' || value.lastActorType === 'admin')
    && (value.lastActorType === 'system' ? value.lastActorId === null : typeof value.lastActorId === 'string')
    && typeof value.lastRequestId === 'string' && /^request_[0-9a-f-]{36}$/u.test(value.lastRequestId)
    && typeof value.lastAuditAction === 'string' && PREVIEW_ACTION_VALUES.includes(value.lastAuditAction)
    && typeof value.lastMutationId === 'string' && /^mutation_[0-9a-f-]{36}$/u.test(value.lastMutationId)
  if (!allNull && !complete) throw new TypeError()
  if (value.attemptId === null) {
    if (value.version !== 1 || value.objectKey !== null || value.claimedSourceSha256 !== null
      || value.sourceSha256 !== null || !['PENDING', 'RETIRED'].includes(value.status)) throw new TypeError()
  } else if (value.version !== 2 || typeof value.objectKey !== 'string'
    || value.objectKey !== `admin-preview/${value.photoId}/v2/${value.attemptId}/preview.webp`
    || typeof value.claimedSourceSha256 !== 'string' || value.status === 'PENDING') throw new TypeError()
}

function validateHistory(value: Row): void {
  if (typeof value.photoId !== 'string' || !isCanonicalGalleryPhotoId(value.photoId)
    || typeof value.attemptId !== 'string' || !isCanonicalGalleryAdminPreviewAttemptId(value.attemptId)
    || typeof value.exactObjectKey !== 'string'
    || value.exactObjectKey !== `admin-preview/${value.photoId}/v${String(value.version)}/${value.attemptId}/preview.webp`
    || !sha(value.claimedSourceSha256) || !nullableSha(value.sourceSha256)
    || !previewStatus(value.attemptStatus) || value.attemptStatus === 'PENDING'
    || !integer(value.version, 2) || !timestamp(value.createdAt) || !timestamp(value.updatedAt)
    || !nullableTimestamp(value.completedAt) || value.updatedAt < value.createdAt) throw new TypeError()
}

function validateMatchingHistory(current: Row, history: Row): void {
  if (current.photoId !== history.photoId || current.attemptId !== history.attemptId
    || current.objectKey !== history.exactObjectKey || current.version !== history.version
    || current.status !== history.attemptStatus
    || current.claimedSourceSha256 !== history.claimedSourceSha256
    || current.sourceSha256 !== history.sourceSha256 || current.updatedAt !== history.updatedAt) throw new TypeError()
}

const PREVIEW_ACTION_VALUES = ['preview.initialized', 'preview.processing_claimed',
  'preview.processing_failed', 'preview.ready', 'preview.retired']

function previewStatus(value: unknown): value is string {
  return typeof value === 'string' && ['PENDING', 'PROCESSING', 'READY', 'FAILED', 'RETIRED'].includes(value)
}

function nullableAttempt(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && isCanonicalGalleryAdminPreviewAttemptId(value))
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function sha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
}

function nullableSha(value: unknown): value is string | null {
  return value === null || sha(value)
}

function integer(value: unknown, minimum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)
    && new Date(value).toISOString() === value
}

function nullableTimestamp(value: unknown): value is string | null {
  return value === null || timestamp(value)
}

function exactRecord(value: unknown, fields: readonly string[]): Row {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError()
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError()
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const keys = Reflect.ownKeys(descriptors)
  if (keys.length !== fields.length || keys.some((key) => typeof key !== 'string')
    || fields.some((field) => !Object.prototype.hasOwnProperty.call(descriptors, field))) throw new TypeError()
  const snapshot: Row = Object.create(null) as Row
  for (const field of fields) {
    const descriptor = descriptors[field]
    if (!descriptor || descriptor.enumerable !== true || !Object.prototype.hasOwnProperty.call(descriptor, 'value')
      || typeof descriptor.get === 'function' || typeof descriptor.set === 'function') throw new TypeError()
    snapshot[field] = descriptor.value
  }
  return snapshot
}
