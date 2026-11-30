import {
  isCanonicalGalleryAdminPreviewAttemptId,
  isCanonicalGalleryPhotoId,
} from './galleryAdminPreviewModel.ts'

export const GALLERY_ADMIN_PREVIEW_AUDIT_ACTOR_PROVENANCE =
  'STRUCTURAL_ONLY_NOT_AUTHENTICATED' as const

export type GalleryAdminPreviewAuditAction =
  | 'preview.initialized'
  | 'preview.processing_claimed'
  | 'preview.processing_failed'
  | 'preview.ready'
  | 'preview.retired'

export type GalleryAdminPreviewAuditStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'READY'
  | 'FAILED'
  | 'RETIRED'

export interface GalleryAdminPreviewAuditActorContext {
  readonly actorType: 'admin' | 'system'
  readonly actorId: string | null
  readonly provenance: typeof GALLERY_ADMIN_PREVIEW_AUDIT_ACTOR_PROVENANCE
}

export interface GalleryAdminPreviewAuditDetails {
  readonly attemptId: string | null
  readonly beforeStatus: GalleryAdminPreviewAuditStatus | null
  readonly afterStatus: GalleryAdminPreviewAuditStatus
  readonly version: number
  readonly revision: number
  readonly mutationId: string
}

export interface GalleryAdminPreviewAuditDescriptor {
  readonly eventId: string
  readonly actorType: 'admin' | 'system'
  readonly actorId: string | null
  readonly action: GalleryAdminPreviewAuditAction
  readonly photoId: string
  readonly requestId: string
  readonly mutationId: string
  readonly attemptId: string | null
  readonly beforeStatus: GalleryAdminPreviewAuditStatus | null
  readonly afterStatus: GalleryAdminPreviewAuditStatus
  readonly version: number
  readonly revision: number
  readonly occurredAt: string
  readonly details: GalleryAdminPreviewAuditDetails
  readonly detailsJson: string
}

const INPUT_KEYS = [
  'eventId', 'actorType', 'actorId', 'action', 'photoId', 'requestId', 'mutationId',
  'attemptId', 'beforeStatus', 'afterStatus', 'version', 'revision', 'occurredAt',
] as const
const ACTOR_KEYS = ['actorType', 'actorId'] as const
const UUID_V4 = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const EVENT_ID = new RegExp(`^audit_${UUID_V4}$`, 'u')
const MUTATION_ID = new RegExp(`^mutation_${UUID_V4}$`, 'u')
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/u
const EMAIL_PATTERN = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/u
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u

type AuditInput = Record<(typeof INPUT_KEYS)[number], unknown>

export function parseGalleryAdminPreviewAuditActorContext(
  value: unknown,
): GalleryAdminPreviewAuditActorContext {
  try {
    const record = exactRecord(value, ACTOR_KEYS)
    return actorContext(record.actorType, record.actorId)
  } catch {
    throw new TypeError('Invalid Gallery Admin Preview audit actor context.')
  }
}

export function parseGalleryAdminPreviewAuditDescriptor(
  value: unknown,
): GalleryAdminPreviewAuditDescriptor {
  try {
    const record = exactRecord(value, INPUT_KEYS) as AuditInput
    const actor = actorContext(record.actorType, record.actorId)
    if (typeof record.eventId !== 'string' || !EVENT_ID.test(record.eventId)
      || typeof record.action !== 'string' || !isAction(record.action)
      || typeof record.photoId !== 'string' || !isCanonicalGalleryPhotoId(record.photoId)
      || typeof record.requestId !== 'string' || !REQUEST_ID.test(record.requestId)
      || typeof record.mutationId !== 'string' || !MUTATION_ID.test(record.mutationId)
      || typeof record.version !== 'number' || !Number.isSafeInteger(record.version)
      || typeof record.revision !== 'number' || !Number.isSafeInteger(record.revision)
      || typeof record.occurredAt !== 'string' || !canonicalTimestamp(record.occurredAt)
      || !isNullableStatus(record.beforeStatus) || !isStatus(record.afterStatus)
      || !isNullableAttemptId(record.attemptId)) throw new TypeError()
    assertTransition(record)
    assertActorAction(actor, record.action)
    const details = Object.freeze({
      attemptId: record.attemptId,
      beforeStatus: record.beforeStatus,
      afterStatus: record.afterStatus,
      version: record.version,
      revision: record.revision,
      mutationId: record.mutationId,
    }) as GalleryAdminPreviewAuditDetails
    return Object.freeze({
      eventId: record.eventId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: record.action,
      photoId: record.photoId,
      requestId: record.requestId,
      mutationId: record.mutationId,
      attemptId: record.attemptId,
      beforeStatus: record.beforeStatus,
      afterStatus: record.afterStatus,
      version: record.version,
      revision: record.revision,
      occurredAt: record.occurredAt,
      details,
      detailsJson: serializeGalleryAdminPreviewAuditDetails(details),
    })
  } catch {
    throw new TypeError('Invalid Gallery Admin Preview audit descriptor.')
  }
}

export function serializeGalleryAdminPreviewAuditDetails(
  value: GalleryAdminPreviewAuditDetails,
): string {
  try {
    const record = exactRecord(value, [
      'attemptId', 'beforeStatus', 'afterStatus', 'version', 'revision', 'mutationId',
    ])
    if (!isNullableAttemptId(record.attemptId) || !isNullableStatus(record.beforeStatus)
      || !isStatus(record.afterStatus) || typeof record.version !== 'number'
      || !Number.isSafeInteger(record.version) || typeof record.revision !== 'number'
      || !Number.isSafeInteger(record.revision) || typeof record.mutationId !== 'string'
      || !MUTATION_ID.test(record.mutationId)) throw new TypeError()
    return JSON.stringify({
      attemptId: record.attemptId,
      beforeStatus: record.beforeStatus,
      afterStatus: record.afterStatus,
      version: record.version,
      revision: record.revision,
      mutationId: record.mutationId,
    })
  } catch {
    throw new TypeError('Invalid Gallery Admin Preview audit details.')
  }
}

function actorContext(actorType: unknown, actorId: unknown): GalleryAdminPreviewAuditActorContext {
  if (actorType === 'system' && actorId === null) {
    return Object.freeze({ actorType, actorId, provenance: GALLERY_ADMIN_PREVIEW_AUDIT_ACTOR_PROVENANCE })
  }
  if (actorType === 'admin' && typeof actorId === 'string' && canonicalEmail(actorId)) {
    return Object.freeze({ actorType, actorId, provenance: GALLERY_ADMIN_PREVIEW_AUDIT_ACTOR_PROVENANCE })
  }
  throw new TypeError()
}

function assertActorAction(
  actor: GalleryAdminPreviewAuditActorContext,
  action: GalleryAdminPreviewAuditAction,
): void {
  if (action !== 'preview.retired' && actor.actorType !== 'system') throw new TypeError()
}

function assertTransition(record: AuditInput): void {
  const matches = (
    action: GalleryAdminPreviewAuditAction,
    beforeStatus: GalleryAdminPreviewAuditStatus | null,
    afterStatus: GalleryAdminPreviewAuditStatus,
    version: number,
    revision: number,
    attempt: 'NULL' | 'PRESENT',
  ) => record.action === action && record.beforeStatus === beforeStatus
    && record.afterStatus === afterStatus && record.version === version
    && record.revision === revision
    && (attempt === 'NULL' ? record.attemptId === null : isNullableAttemptId(record.attemptId) && record.attemptId !== null)
  if (matches('preview.initialized', null, 'PENDING', 1, 0, 'NULL')
    || matches('preview.processing_claimed', 'PENDING', 'PROCESSING', 2, 1, 'PRESENT')
    || matches('preview.processing_failed', 'PROCESSING', 'FAILED', 2, 2, 'PRESENT')
    || matches('preview.ready', 'PROCESSING', 'READY', 2, 2, 'PRESENT')
    || matches('preview.retired', 'PENDING', 'RETIRED', 1, 1, 'NULL')
    || matches('preview.retired', 'PROCESSING', 'RETIRED', 2, 2, 'PRESENT')
    || matches('preview.retired', 'READY', 'RETIRED', 2, 3, 'PRESENT')
    || matches('preview.retired', 'FAILED', 'RETIRED', 2, 3, 'PRESENT')) return
  throw new TypeError()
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

function isAction(value: string): value is GalleryAdminPreviewAuditAction {
  return [
    'preview.initialized', 'preview.processing_claimed', 'preview.processing_failed',
    'preview.ready', 'preview.retired',
  ].includes(value)
}

function isStatus(value: unknown): value is GalleryAdminPreviewAuditStatus {
  return typeof value === 'string'
    && ['PENDING', 'PROCESSING', 'READY', 'FAILED', 'RETIRED'].includes(value)
}

function isNullableStatus(value: unknown): value is GalleryAdminPreviewAuditStatus | null {
  return value === null || isStatus(value)
}

function isNullableAttemptId(value: unknown): value is string | null {
  return value === null || isCanonicalGalleryAdminPreviewAttemptId(value)
}

function canonicalEmail(value: string): boolean {
  const separator = value.indexOf('@')
  return value === value.trim().toLowerCase() && value.length <= 254
    && separator > 0 && separator <= 64 && EMAIL_PATTERN.test(value)
}

function canonicalTimestamp(value: string): boolean {
  const milliseconds = Date.parse(value)
  return UTC_MILLISECONDS.test(value) && Number.isFinite(milliseconds)
    && new Date(milliseconds).toISOString() === value
}
