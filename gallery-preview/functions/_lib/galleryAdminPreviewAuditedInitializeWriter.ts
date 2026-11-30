import { parseGalleryAdminPreviewAuditDescriptor } from './galleryAdminPreviewAuditContract.ts'
import {
  reconcileGalleryAdminPreviewAudit,
  type GalleryAdminPreviewAuditReconciliationResult,
} from './galleryAdminPreviewAuditReconciliationContract.ts'
import { GalleryAdminPreviewAuditReconciliationReader } from './galleryAdminPreviewAuditReconciliationReader.ts'
import { isCanonicalGalleryPhotoId } from './galleryAdminPreviewModel.ts'

export const GALLERY_ADMIN_PREVIEW_AUDITED_INITIALIZE_RUNTIME_STATUS =
  'LOCAL_ONLY_NOT_AUTHORIZED_FOR_RUNTIME' as const

export const GALLERY_ADMIN_PREVIEW_AUDITED_INITIALIZE_SQL = `
  INSERT INTO gallery_admin_preview_derivatives (
    photo_id, version, status, attempt_id, object_key,
    source_sha256, mime_type, byte_length, width, height, error_code,
    revision, created_at, updated_at, completed_at, claimed_source_sha256,
    last_audit_event_id, last_actor_type, last_actor_id, last_request_id,
    last_audit_action, last_mutation_id
  )
  SELECT
    photo.id, 1, 'PENDING', NULL, NULL,
    NULL, NULL, NULL, NULL, NULL, NULL,
    0, ?, ?, NULL, NULL,
    ?, 'system', NULL, ?, 'preview.initialized', ?
  FROM gallery_photos AS photo
  WHERE photo.id = ?
    AND photo.status = 'pending'
    AND NOT EXISTS (
      SELECT 1
      FROM gallery_admin_preview_derivatives AS current
      WHERE current.photo_id = ?
    )
`

export type GalleryAdminPreviewAuditedInitializeDispatchOutcome =
  | 'NOT_DISPATCHED'
  | 'RESOLVED_ONE_ROW'
  | 'RESOLVED_ZERO_ROWS'
  | 'OUTCOME_UNKNOWN'
  | 'INPUT_INTEGRITY_FAILURE'

export interface GalleryAdminPreviewAuditedInitializeResult {
  readonly dispatchOutcome: GalleryAdminPreviewAuditedInitializeDispatchOutcome
  readonly reconciliation: GalleryAdminPreviewAuditReconciliationResult | null
  readonly confirmedCommitted: boolean
  readonly safeRetry: 'FORBIDDEN'
  readonly cleanupAllowed: false
}

export interface GalleryAdminPreviewAuditedInitializeWriterDependencies {
  readonly database: D1Database
  readonly now: () => unknown
  readonly createEventId: () => unknown
  readonly createMutationId: () => unknown
  readonly createRequestId: () => unknown
}

interface InitializeTarget {
  readonly eventId: string
  readonly actorType: 'system'
  readonly actorId: null
  readonly action: 'preview.initialized'
  readonly photoId: string
  readonly requestId: string
  readonly mutationId: string
  readonly attemptId: null
  readonly beforeStatus: null
  readonly afterStatus: 'PENDING'
  readonly version: 1
  readonly revision: 0
  readonly occurredAt: string
}

interface InitializeCommand {
  readonly target: InitializeTarget
  readonly expectedCurrent: null
  readonly expectedHistory: null
}

type TrustedDependencies = Readonly<{
  database: D1Database
  now: () => unknown
  createEventId: () => unknown
  createMutationId: () => unknown
  createRequestId: () => unknown
}>

export class GalleryAdminPreviewAuditedInitializeWriter {
  private readonly dependencies: TrustedDependencies | null

  constructor(value: GalleryAdminPreviewAuditedInitializeWriterDependencies) {
    this.dependencies = snapshotDependencies(value)
  }

  async initialize(photoId: string): Promise<GalleryAdminPreviewAuditedInitializeResult> {
    if (this.dependencies === null || !isCanonicalGalleryPhotoId(photoId)) {
      return terminal('INPUT_INTEGRITY_FAILURE')
    }

    const command = createCommand(this.dependencies, photoId)
    if (command === null) return terminal('INPUT_INTEGRITY_FAILURE')

    let statement: D1PreparedStatement
    try {
      statement = this.dependencies.database.prepare(GALLERY_ADMIN_PREVIEW_AUDITED_INITIALIZE_SQL)
        .bind(
          command.target.occurredAt,
          command.target.occurredAt,
          command.target.eventId,
          command.target.requestId,
          command.target.mutationId,
          command.target.photoId,
          command.target.photoId,
        )
    } catch {
      return terminal('NOT_DISPATCHED')
    }

    let dispatchOutcome: GalleryAdminPreviewAuditedInitializeDispatchOutcome
    try {
      dispatchOutcome = parseDispatchOutcome(await statement.run())
    } catch {
      dispatchOutcome = 'OUTCOME_UNKNOWN'
    }

    const reader = new GalleryAdminPreviewAuditReconciliationReader(this.dependencies.database)
    let evidence: unknown
    try {
      evidence = await reader.read(command)
    } catch {
      evidence = Object.freeze({ kind: 'READ_UNAVAILABLE' as const })
    }
    const reconciliation = reconcileGalleryAdminPreviewAudit(command, evidence)
    return Object.freeze({
      dispatchOutcome,
      reconciliation,
      confirmedCommitted: reconciliation.outcome === 'CONFIRMED_COMMITTED',
      safeRetry: 'FORBIDDEN' as const,
      cleanupAllowed: false as const,
    })
  }
}

function createCommand(
  dependencies: TrustedDependencies,
  photoId: string,
): Readonly<InitializeCommand> | null {
  try {
    const occurredAt = dependencies.now()
    const eventId = dependencies.createEventId()
    const mutationId = dependencies.createMutationId()
    const requestId = dependencies.createRequestId()
    const parsed = parseGalleryAdminPreviewAuditDescriptor({
      eventId,
      actorType: 'system',
      actorId: null,
      action: 'preview.initialized',
      photoId,
      requestId,
      mutationId,
      attemptId: null,
      beforeStatus: null,
      afterStatus: 'PENDING',
      version: 1,
      revision: 0,
      occurredAt,
    })
    const target: InitializeTarget = Object.freeze({
      eventId: parsed.eventId,
      actorType: 'system',
      actorId: null,
      action: 'preview.initialized',
      photoId: parsed.photoId,
      requestId: parsed.requestId,
      mutationId: parsed.mutationId,
      attemptId: null,
      beforeStatus: null,
      afterStatus: 'PENDING',
      version: 1,
      revision: 0,
      occurredAt: parsed.occurredAt,
    })
    return Object.freeze({ target, expectedCurrent: null, expectedHistory: null })
  } catch {
    return null
  }
}

function snapshotDependencies(value: unknown): TrustedDependencies | null {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const fields = ['database', 'now', 'createEventId', 'createMutationId', 'createRequestId'] as const
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const keys = Reflect.ownKeys(descriptors)
    if (keys.length !== fields.length || keys.some((key) => typeof key !== 'string')
      || fields.some((field) => !keys.includes(field))) return null
    const snapshot = Object.create(null) as Record<string, unknown>
    for (const field of fields) {
      const descriptor = descriptors[field]
      if (!descriptor || descriptor.enumerable !== true || !('value' in descriptor)) return null
      snapshot[field] = descriptor.value
    }
    if (snapshot.database === null || typeof snapshot.database !== 'object'
      || typeof snapshot.now !== 'function' || typeof snapshot.createEventId !== 'function'
      || typeof snapshot.createMutationId !== 'function' || typeof snapshot.createRequestId !== 'function') return null
    return Object.freeze(snapshot) as TrustedDependencies
  } catch {
    return null
  }
}

function parseDispatchOutcome(value: unknown): GalleryAdminPreviewAuditedInitializeDispatchOutcome {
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

function classifyChanges(value: unknown): GalleryAdminPreviewAuditedInitializeDispatchOutcome {
  if (value === 1) return 'RESOLVED_ONE_ROW'
  if (value === 0) return 'RESOLVED_ZERO_ROWS'
  return 'OUTCOME_UNKNOWN'
}

function terminal(
  dispatchOutcome: 'NOT_DISPATCHED' | 'INPUT_INTEGRITY_FAILURE',
): GalleryAdminPreviewAuditedInitializeResult {
  return Object.freeze({
    dispatchOutcome,
    reconciliation: null,
    confirmedCommitted: false,
    safeRetry: 'FORBIDDEN' as const,
    cleanupAllowed: false as const,
  })
}
