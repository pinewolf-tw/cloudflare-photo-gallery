import {
  parseGalleryAdminPreviewAuditDescriptor,
  serializeGalleryAdminPreviewAuditDetails,
  type GalleryAdminPreviewAuditDescriptor,
} from './galleryAdminPreviewAuditContract.ts'
import {
  isCanonicalGalleryAdminPreviewAttemptId,
  isCanonicalGalleryPhotoId,
} from './galleryAdminPreviewModel.ts'

export type GalleryAdminPreviewAuditReconciliationOutcome =
  | 'CONFIRMED_COMMITTED'
  | 'CONFIRMED_NOT_COMMITTED'
  | 'STALE_AUDIT_FENCING'
  | 'INTEGRITY_MISMATCH'
  | 'AUTHORITATIVE_READ_UNAVAILABLE'
  | 'AMBIGUOUS_OUTCOME'

export interface GalleryAdminPreviewAuditReconciliationResult {
  readonly outcome: GalleryAdminPreviewAuditReconciliationOutcome
  readonly safeRetry: 'FORBIDDEN'
  readonly cleanupAllowed: false
}

export function reconcileGalleryAdminPreviewAudit(
  commandValue: unknown,
  evidenceValue: unknown,
): GalleryAdminPreviewAuditReconciliationResult {
  try {
    const command = parseCommand(commandValue)
    const evidenceKind = exactRecord(evidenceValue, ['kind'], [
      'current', 'history', 'targetAudit', 'latestAudit', 'mutationAudit', 'auditedChain',
    ])
    if (evidenceKind.kind === 'READ_UNAVAILABLE') {
      if (Object.keys(evidenceKind).length !== 1) return result('INTEGRITY_MISMATCH')
      return result('AUTHORITATIVE_READ_UNAVAILABLE')
    }
    if (evidenceKind.kind !== 'READ_RESULT') return result('INTEGRITY_MISMATCH')
    const evidence = parseReadResult(evidenceKind)
    return classify(command, evidence)
  } catch {
    return result('INTEGRITY_MISMATCH')
  }
}

interface ParsedCommand {
  readonly target: GalleryAdminPreviewAuditDescriptor
  readonly expectedCurrent: CurrentSnapshot | null
  readonly expectedHistory: HistorySnapshot | null
}

interface ParsedEvidence {
  readonly current: CurrentSnapshot | null
  readonly history: HistorySnapshot | null
  readonly targetAudit: GalleryAdminPreviewAuditDescriptor | null
  readonly latestAudit: GalleryAdminPreviewAuditDescriptor | null
  readonly mutationAudit: GalleryAdminPreviewAuditDescriptor | null
  readonly auditedChain: readonly GalleryAdminPreviewAuditDescriptor[]
}

interface CurrentSnapshot {
  readonly photoId: string
  readonly status: Status
  readonly attemptId: string | null
  readonly objectKey: string | null
  readonly claimedSourceSha256: string | null
  readonly sourceSha256: string | null
  readonly version: number
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly lastAuditEventId: string | null
  readonly lastActorType: 'admin' | 'system' | null
  readonly lastActorId: string | null
  readonly lastRequestId: string | null
  readonly lastAuditAction: GalleryAdminPreviewAuditDescriptor['action'] | null
  readonly lastMutationId: string | null
}

interface HistorySnapshot {
  readonly photoId: string
  readonly attemptId: string
  readonly exactObjectKey: string
  readonly claimedSourceSha256: string
  readonly sourceSha256: string | null
  readonly attemptStatus: Exclude<Status, 'PENDING'>
  readonly version: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly completedAt: string | null
}

type Status = 'PENDING' | 'PROCESSING' | 'READY' | 'FAILED' | 'RETIRED'

function parseCommand(value: unknown): ParsedCommand {
  const record = exactRecord(value, ['target', 'expectedCurrent', 'expectedHistory'])
  const target = parseGalleryAdminPreviewAuditDescriptor(record.target)
  const expectedCurrent = nullableCurrent(record.expectedCurrent)
  const expectedHistory = nullableHistory(record.expectedHistory)
  validateCurrentHistory(expectedCurrent, expectedHistory)
  return Object.freeze({ target, expectedCurrent, expectedHistory })
}

function parseReadResult(record: Record<string, unknown>): ParsedEvidence {
  const required = exactRecord(record, [
    'kind', 'current', 'history', 'targetAudit', 'latestAudit', 'mutationAudit', 'auditedChain',
  ])
  const current = nullableCurrent(required.current)
  const history = nullableHistory(required.history)
  validateCurrentHistory(current, history)
  const targetAudit = parseLookup(required.targetAudit)
  const latestAudit = parseLookup(required.latestAudit)
  const mutationAudit = parseLookup(required.mutationAudit)
  if (!Array.isArray(required.auditedChain)) throw new TypeError()
  const auditedChain = Object.freeze(required.auditedChain.map(parseAuditRow))
  return Object.freeze({ current, history, targetAudit, latestAudit, mutationAudit, auditedChain })
}

function parseLookup(value: unknown): GalleryAdminPreviewAuditDescriptor | null {
  const record = exactRecord(value, ['kind'], ['value'])
  if (record.kind === 'NOT_FOUND') {
    if (Object.keys(record).length !== 1) throw new TypeError()
    return null
  }
  if (record.kind !== 'FOUND' || !Object.prototype.hasOwnProperty.call(record, 'value')) throw new TypeError()
  return parseAuditRow(record.value)
}

function parseAuditRow(value: unknown): GalleryAdminPreviewAuditDescriptor {
  const record = exactRecord(value, [
    'eventId', 'actorType', 'actorId', 'action', 'photoId', 'requestId',
    'mutationId', 'detailsJson', 'createdAt',
  ])
  if (typeof record.detailsJson !== 'string') throw new TypeError()
  const details = JSON.parse(record.detailsJson) as unknown
  const parsedDetails = exactRecord(details, [
    'attemptId', 'beforeStatus', 'afterStatus', 'version', 'revision', 'mutationId',
  ])
  const descriptor = parseGalleryAdminPreviewAuditDescriptor({
    eventId: record.eventId,
    actorType: record.actorType,
    actorId: record.actorId,
    action: record.action,
    photoId: record.photoId,
    requestId: record.requestId,
    mutationId: record.mutationId,
    attemptId: parsedDetails.attemptId,
    beforeStatus: parsedDetails.beforeStatus,
    afterStatus: parsedDetails.afterStatus,
    version: parsedDetails.version,
    revision: parsedDetails.revision,
    occurredAt: record.createdAt,
  })
  if (record.detailsJson !== serializeGalleryAdminPreviewAuditDetails(descriptor.details)) throw new TypeError()
  return descriptor
}

function nullableCurrent(value: unknown): CurrentSnapshot | null {
  if (value === null) return null
  const record = exactRecord(value, [
    'photoId', 'status', 'attemptId', 'objectKey', 'claimedSourceSha256', 'sourceSha256',
    'version', 'revision', 'createdAt', 'updatedAt', 'lastAuditEventId', 'lastActorType',
    'lastActorId', 'lastRequestId', 'lastAuditAction', 'lastMutationId',
  ])
  if (typeof record.photoId !== 'string' || !isCanonicalGalleryPhotoId(record.photoId)
    || !status(record.status) || !nullableAttempt(record.attemptId)
    || !nullableString(record.objectKey) || !nullableSha(record.claimedSourceSha256)
    || !nullableSha(record.sourceSha256) || !safeInteger(record.version, 1)
    || !safeInteger(record.revision, 0) || !timestamp(record.createdAt)
    || !timestamp(record.updatedAt) || record.updatedAt < record.createdAt) throw new TypeError()
  const fencing = [record.lastAuditEventId, record.lastActorType, record.lastActorId,
    record.lastRequestId, record.lastAuditAction, record.lastMutationId]
  const allNull = fencing.every((item) => item === null)
  const complete = typeof record.lastAuditEventId === 'string'
    && (record.lastActorType === 'admin' || record.lastActorType === 'system')
    && (record.lastActorType === 'system' ? record.lastActorId === null : typeof record.lastActorId === 'string')
    && typeof record.lastRequestId === 'string' && typeof record.lastAuditAction === 'string'
    && typeof record.lastMutationId === 'string'
  if (!allNull && !complete) throw new TypeError()
  return Object.freeze(record as unknown as CurrentSnapshot)
}

function nullableHistory(value: unknown): HistorySnapshot | null {
  if (value === null) return null
  const record = exactRecord(value, [
    'photoId', 'attemptId', 'exactObjectKey', 'claimedSourceSha256', 'sourceSha256',
    'attemptStatus', 'version', 'createdAt', 'updatedAt', 'completedAt',
  ])
  if (typeof record.photoId !== 'string' || !isCanonicalGalleryPhotoId(record.photoId)
    || typeof record.attemptId !== 'string' || !isCanonicalGalleryAdminPreviewAttemptId(record.attemptId)
    || typeof record.exactObjectKey !== 'string' || !sha(record.claimedSourceSha256)
    || !nullableSha(record.sourceSha256) || !status(record.attemptStatus)
    || record.attemptStatus === 'PENDING' || !safeInteger(record.version, 2)
    || !timestamp(record.createdAt) || !timestamp(record.updatedAt)
    || !nullableTimestamp(record.completedAt) || record.updatedAt < record.createdAt) throw new TypeError()
  return Object.freeze(record as unknown as HistorySnapshot)
}

function validateCurrentHistory(current: CurrentSnapshot | null, history: HistorySnapshot | null): void {
  if (current === null) {
    if (history !== null) throw new TypeError()
    return
  }
  if (current.attemptId === null) {
    if (history !== null || current.objectKey !== null || current.version !== 1) throw new TypeError()
    return
  }
  if (history === null || history.photoId !== current.photoId || history.attemptId !== current.attemptId
    || history.exactObjectKey !== current.objectKey || history.version !== current.version
    || history.attemptStatus !== current.status || history.claimedSourceSha256 !== current.claimedSourceSha256
    || history.sourceSha256 !== current.sourceSha256 || history.updatedAt !== current.updatedAt) throw new TypeError()
}

function classify(command: ParsedCommand, evidence: ParsedEvidence): GalleryAdminPreviewAuditReconciliationResult {
  const { target } = command
  const collision = evidence.mutationAudit
  if (collision !== null && (collision.eventId !== target.eventId
    || collision.photoId !== target.photoId || collision.mutationId !== target.mutationId)) {
    return result('INTEGRITY_MISMATCH')
  }
  if (evidence.targetAudit !== null && !sameAuditIdentity(evidence.targetAudit, target)) {
    return result('INTEGRITY_MISMATCH')
  }
  const latest = classifyLatest(evidence.current, evidence.latestAudit)
  if (latest !== null) return result(latest)
  if (evidence.targetAudit === null && collision === null) {
    if (sameNullable(evidence.current, command.expectedCurrent)
      && sameNullable(evidence.history, command.expectedHistory)) return result('CONFIRMED_NOT_COMMITTED')
    return result('AMBIGUOUS_OUTCOME')
  }
  if (evidence.targetAudit === null || collision === null) return result('INTEGRITY_MISMATCH')
  if (!sameAuditIdentity(evidence.targetAudit, target)
    || !sameAuditIdentity(collision, target)) return result('INTEGRITY_MISMATCH')
  return classifyChain(target, evidence)
}

function classifyLatest(
  current: CurrentSnapshot | null,
  latestAudit: GalleryAdminPreviewAuditDescriptor | null,
): GalleryAdminPreviewAuditReconciliationOutcome | null {
  if (current === null) return latestAudit === null ? null : 'INTEGRITY_MISMATCH'
  if (current.lastAuditEventId === null) return latestAudit === null ? null : 'INTEGRITY_MISMATCH'
  if (latestAudit === null) return 'INTEGRITY_MISMATCH'
  if (latestAudit.eventId !== current.lastAuditEventId
    || latestAudit.mutationId !== current.lastMutationId
    || latestAudit.photoId !== current.photoId
    || latestAudit.actorType !== current.lastActorType
    || latestAudit.actorId !== current.lastActorId
    || latestAudit.requestId !== current.lastRequestId
    || latestAudit.action !== current.lastAuditAction) return 'INTEGRITY_MISMATCH'
  if (latestAudit.afterStatus === current.status && latestAudit.attemptId === current.attemptId
    && latestAudit.version === current.version && latestAudit.revision === current.revision
    && latestAudit.occurredAt === current.updatedAt) return null
  if (current.updatedAt > latestAudit.occurredAt && current.revision > latestAudit.revision
    && legalDescendant(latestAudit, current)) return 'STALE_AUDIT_FENCING'
  return 'INTEGRITY_MISMATCH'
}

function classifyChain(
  target: GalleryAdminPreviewAuditDescriptor,
  evidence: ParsedEvidence,
): GalleryAdminPreviewAuditReconciliationResult {
  if (evidence.current === null || evidence.latestAudit === null) return result('AMBIGUOUS_OUTCOME')
  const chain = evidence.auditedChain
  if (chain.length === 0 || !sameAuditIdentity(chain[0], target)
    || !sameAuditIdentity(chain[chain.length - 1], evidence.latestAudit)) return result('AMBIGUOUS_OUTCOME')
  for (let index = 1; index < chain.length; index += 1) {
    const previous = chain[index - 1]
    const next = chain[index]
    if (next.photoId !== previous.photoId || next.beforeStatus !== previous.afterStatus
      || next.revision !== previous.revision + 1 || !legalAuditTransition(previous, next)) {
      return result('INTEGRITY_MISMATCH')
    }
    if (previous.attemptId !== null && next.attemptId !== previous.attemptId) {
      return result('INTEGRITY_MISMATCH')
    }
  }
  return result('CONFIRMED_COMMITTED')
}

function legalAuditTransition(
  previous: GalleryAdminPreviewAuditDescriptor,
  next: GalleryAdminPreviewAuditDescriptor,
): boolean {
  if (previous.afterStatus === 'PENDING') return next.action === 'preview.processing_claimed'
  if (previous.afterStatus === 'PROCESSING') {
    return ['preview.processing_failed', 'preview.ready', 'preview.retired'].includes(next.action)
  }
  return ['READY', 'FAILED'].includes(previous.afterStatus) && next.action === 'preview.retired'
}

function legalDescendant(audit: GalleryAdminPreviewAuditDescriptor, current: CurrentSnapshot): boolean {
  if (audit.afterStatus === 'PENDING') return current.revision > 0
  if (audit.afterStatus === 'PROCESSING') {
    return audit.attemptId === current.attemptId
      && ['READY', 'FAILED', 'RETIRED'].includes(current.status)
  }
  return ['READY', 'FAILED'].includes(audit.afterStatus)
    && current.status === 'RETIRED' && audit.attemptId === current.attemptId
}

function sameAuditIdentity(
  left: GalleryAdminPreviewAuditDescriptor,
  right: GalleryAdminPreviewAuditDescriptor,
): boolean {
  return left.eventId === right.eventId && left.mutationId === right.mutationId
    && left.photoId === right.photoId && left.action === right.action
    && left.actorType === right.actorType && left.actorId === right.actorId
    && left.requestId === right.requestId && left.attemptId === right.attemptId
    && left.beforeStatus === right.beforeStatus && left.afterStatus === right.afterStatus
    && left.version === right.version && left.revision === right.revision
    && left.occurredAt === right.occurredAt
}

function sameNullable(left: object | null, right: object | null): boolean {
  return left === null || right === null
    ? left === right
    : JSON.stringify(left) === JSON.stringify(right)
}

function exactRecord(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError()
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const keys = Reflect.ownKeys(descriptors)
  if (keys.some((key) => typeof key !== 'string')
    || required.some((key) => !keys.includes(key))
    || keys.some((key) => typeof key === 'string' && !required.includes(key) && !optional.includes(key))) {
    throw new TypeError()
  }
  return Object.fromEntries(keys.map((key) => {
    const descriptor = descriptors[key as string]
    if (!descriptor || descriptor.enumerable !== true || !('value' in descriptor)) throw new TypeError()
    return [key, descriptor.value]
  }))
}

function result(outcome: GalleryAdminPreviewAuditReconciliationOutcome): GalleryAdminPreviewAuditReconciliationResult {
  return Object.freeze({ outcome, safeRetry: 'FORBIDDEN' as const, cleanupAllowed: false as const })
}

function status(value: unknown): value is Status {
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
function safeInteger(value: unknown, minimum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
}
function timestamp(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)
    && new Date(value).toISOString() === value
}
function nullableTimestamp(value: unknown): value is string | null {
  return value === null || timestamp(value)
}
