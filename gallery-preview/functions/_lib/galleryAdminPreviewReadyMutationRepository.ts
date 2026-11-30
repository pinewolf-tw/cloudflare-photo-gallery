import {
  isCanonicalGalleryAdminPreviewAttemptId,
  isCanonicalGalleryPhotoId,
} from './galleryAdminPreviewModel.ts'
import type { GalleryAdminPreviewPublicationRecord } from './galleryAdminPreviewSealedPublisher.ts'
import {
  TrustedGalleryAdminPreviewReconciliationOrchestrator,
} from './galleryAdminPreviewReconciliationOrchestrator.ts'
import type {
  CompleteReadyCommand,
  GalleryAdminPreviewReconciliationResult,
} from './galleryAdminPreviewReconciliation.ts'
import type { GalleryAdminPreviewReader } from './galleryAdminPreviewRepository.ts'

const SHA256 = /^[0-9a-f]{64}$/u

export type GalleryAdminPreviewReadyOutcome =
  | 'NOT_STARTED'
  | 'READY_CONFIRMED'
  | 'STATE_CHANGED'
  | 'D1_OUTCOME_UNKNOWN'
  | 'DATA_INTEGRITY_FAILURE'

export interface GalleryAdminPreviewReadyResult {
  readonly outcome: GalleryAdminPreviewReadyOutcome
  readonly readyConfirmed: boolean
  readonly safeRetry: 'FORBIDDEN'
  readonly cleanupAllowed: false
}

export interface GalleryAdminPreviewReadyMutationRepository {
  complete(publication: GalleryAdminPreviewPublicationRecord): Promise<GalleryAdminPreviewReadyResult>
}

export interface GalleryAdminPreviewReadyMutationRepositoryDependencies {
  readonly database: Pick<D1Database, 'prepare'>
  readonly reader: GalleryAdminPreviewReader
  readonly now: () => string
}

export const GALLERY_ADMIN_PREVIEW_READY_SQL = `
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
      completed_at = ?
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
      SELECT 1
      FROM gallery_photos AS photo
      WHERE photo.id = current.photo_id
        AND photo.status = 'pending'
        AND photo.original_sha256 = current.claimed_source_sha256
    )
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

export function createGalleryAdminPreviewReadyMutationRepository(
  dependencies: Readonly<GalleryAdminPreviewReadyMutationRepositoryDependencies>,
): GalleryAdminPreviewReadyMutationRepository {
  const dependencySnapshot = exactRecord(dependencies, ['database', 'reader', 'now'], ['database', 'reader', 'now'])
  if (dependencySnapshot === null || dependencySnapshot.database === null
    || typeof dependencySnapshot.database !== 'object' || dependencySnapshot.reader === null
    || typeof dependencySnapshot.reader !== 'object' || typeof dependencySnapshot.now !== 'function') {
    throw new TypeError('Trusted READY repository dependencies are required.')
  }
  const database = dependencySnapshot.database as Pick<D1Database, 'prepare'>
  const now = dependencySnapshot.now as () => string
  const orchestrator = new TrustedGalleryAdminPreviewReconciliationOrchestrator(
    dependencySnapshot.reader as GalleryAdminPreviewReader,
  )

  async function complete(
    publication: GalleryAdminPreviewPublicationRecord,
  ): Promise<GalleryAdminPreviewReadyResult> {
    let snapshot: GalleryAdminPreviewPublicationRecord | null
    try {
      snapshot = snapshotPublication(publication)
    } catch {
      snapshot = null
    }
    if (snapshot === null) return result('NOT_STARTED')
    let timestamp: unknown
    try {
      timestamp = now()
    } catch {
      return result('NOT_STARTED')
    }
    if (!canonicalTimestamp(timestamp) || timestamp < snapshot.finalSession.claim.updatedAt) {
      return result('NOT_STARTED')
    }
    const command = Object.freeze({
      photoId: snapshot.photoId,
      expectedCreatedAt: snapshot.finalSession.claim.expectedCreatedAt,
      attemptCreatedAt: snapshot.finalSession.claim.updatedAt,
      attemptId: snapshot.attemptId,
      exactObjectKey: snapshot.exactObjectKey,
      sourceSha256: snapshot.finalSession.source.originalSha256,
      mimeType: 'image/webp' as const,
      byteLength: snapshot.thumbnail.byteLength,
      width: snapshot.thumbnail.width,
      height: snapshot.thumbnail.height,
      completedAt: timestamp,
      updatedAt: timestamp,
    })

    let malformedDispatch = false
    try {
      const statement = database.prepare(GALLERY_ADMIN_PREVIEW_READY_SQL).bind(
        command.sourceSha256,
        command.byteLength,
        command.width,
        command.height,
        command.updatedAt,
        command.completedAt,
        command.photoId,
        command.expectedCreatedAt,
        command.updatedAt,
        command.attemptId,
        command.exactObjectKey,
        command.sourceSha256,
        command.attemptCreatedAt,
      )
      const response = await statement.run()
      malformedDispatch = parseChanges(response) === null
    } catch {
      // An exception cannot prove rollback; authoritative reconciliation remains mandatory.
    }

    const reconciliation = await reconcile(orchestrator, command)
    if (reconciliation?.decision === 'CONFIRMED_COMMITTED') return result('READY_CONFIRMED')
    if (malformedDispatch || reconciliation === null) return result('DATA_INTEGRITY_FAILURE')
    return result(mapDecision(reconciliation))
  }

  return Object.freeze({ complete })
}

async function reconcile(
  orchestrator: TrustedGalleryAdminPreviewReconciliationOrchestrator,
  command: Readonly<CompleteReadyCommand>,
): Promise<GalleryAdminPreviewReconciliationResult | null> {
  try {
    return snapshotReconciliation(await orchestrator.reconcileReady(command))
  } catch {
    return Object.freeze({ decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN' })
  }
}

function mapDecision(value: GalleryAdminPreviewReconciliationResult): GalleryAdminPreviewReadyOutcome {
  if (value.decision === 'CONFIRMED_COMMITTED') return 'READY_CONFIRMED'
  if (value.decision === 'CONFIRMED_NOT_COMMITTED') return 'STATE_CHANGED'
  if (value.decision === 'DATA_INTEGRITY_FAILURE') return 'DATA_INTEGRITY_FAILURE'
  return 'D1_OUTCOME_UNKNOWN'
}

function result(outcome: GalleryAdminPreviewReadyOutcome): GalleryAdminPreviewReadyResult {
  return Object.freeze({
    outcome,
    readyConfirmed: outcome === 'READY_CONFIRMED',
    safeRetry: 'FORBIDDEN' as const,
    cleanupAllowed: false as const,
  })
}

function snapshotPublication(value: unknown): GalleryAdminPreviewPublicationRecord | null {
  const publication = exactRecord(value, [
    'outcome', 'confirmationPath', 'effectConfirmed', 'photoId', 'version', 'revision',
    'attemptId', 'exactObjectKey', 'photographerName', 'thumbnailSha256', 'thumbnail', 'finalSession',
  ], ['thumbnail', 'finalSession'])
  if (publication === null) return null
  const thumbnail = exactRecord(publication.thumbnail, ['bytes', 'byteLength', 'mimeType', 'width', 'height'], ['bytes'])
  const session = exactRecord(publication.finalSession, ['revision', 'source', 'claim'], ['source', 'claim'])
  if (thumbnail === null || session === null) return null
  const source = exactRecord(session.source, [
    'photoId', 'photoStatus', 'originalObjectKey', 'originalSha256', 'originalMimeType',
  ])
  const claim = exactRecord(session.claim, [
    'photoId', 'expectedCreatedAt', 'attemptId', 'exactObjectKey', 'claimedSourceSha256', 'updatedAt',
  ])
  if (source === null || claim === null || publication.outcome !== 'PUT_CONFIRMED'
    || publication.effectConfirmed !== true || !isCanonicalGalleryPhotoId(publication.photoId)
    || publication.version !== 2 || publication.revision !== 1
    || !isCanonicalGalleryAdminPreviewAttemptId(publication.attemptId)
    || typeof publication.exactObjectKey !== 'string'
    || publication.exactObjectKey !== `admin-preview/${publication.photoId}/v2/${publication.attemptId}/preview.webp`
    || !SHA256.test(stringValue(publication.thumbnailSha256)) || thumbnail.mimeType !== 'image/webp'
    || !(thumbnail.bytes instanceof ArrayBuffer)
    || Object.getPrototypeOf(thumbnail.bytes) !== ArrayBuffer.prototype
    || thumbnail.bytes.byteLength !== thumbnail.byteLength
    || !positiveInteger(thumbnail.byteLength) || !positiveInteger(thumbnail.width)
    || !positiveInteger(thumbnail.height) || Math.max(thumbnail.width, thumbnail.height) > 480
    || session.revision !== 1 || source.photoId !== publication.photoId || source.photoStatus !== 'pending'
    || !SHA256.test(stringValue(source.originalSha256)) || claim.photoId !== publication.photoId
    || claim.attemptId !== publication.attemptId || claim.exactObjectKey !== publication.exactObjectKey
    || claim.claimedSourceSha256 !== source.originalSha256
    || !canonicalTimestamp(claim.expectedCreatedAt) || !canonicalTimestamp(claim.updatedAt)) return null
  return Object.freeze({
    ...publication,
    thumbnail: Object.freeze({ ...thumbnail }),
    finalSession: Object.freeze({
      revision: 1 as const,
      source: Object.freeze({ ...source }),
      claim: Object.freeze({ ...claim }),
    }),
  }) as unknown as GalleryAdminPreviewPublicationRecord
}

function parseChanges(value: unknown): 0 | 1 | null {
  const resultRecord = looseDataRecord(value)
  if (resultRecord === null) return null
  const meta = looseDataRecord(resultRecord.meta)
  if (meta === null || !Number.isSafeInteger(meta.changes)) return null
  return meta.changes === 0 || meta.changes === 1 ? meta.changes : null
}

function snapshotReconciliation(value: unknown): GalleryAdminPreviewReconciliationResult | null {
  const record = exactRecord(value, ['decision', 'safeRetry'])
  if (record === null || !['CONFIRMED_COMMITTED', 'CONFIRMED_NOT_COMMITTED',
    'STILL_AMBIGUOUS', 'DATA_INTEGRITY_FAILURE'].includes(stringValue(record.decision))
    || record.safeRetry !== 'FORBIDDEN') return null
  return Object.freeze({ decision: record.decision, safeRetry: 'FORBIDDEN' }) as GalleryAdminPreviewReconciliationResult
}

function exactRecord(
  value: unknown,
  requiredKeys: readonly string[],
  nestedKeys: readonly string[] = [],
): Readonly<Record<string, any>> | null {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const keys = Reflect.ownKeys(descriptors)
    if (keys.length !== requiredKeys.length || keys.some((key) => typeof key !== 'string')
      || requiredKeys.some((key) => !keys.includes(key))) return null
    const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of requiredKeys) {
      const descriptor = descriptors[key]
      if (!descriptor || descriptor.enumerable !== true || !('value' in descriptor)) return null
      const field = descriptor.value
      if (!nestedKeys.includes(key) && field !== null
        && (typeof field === 'object' || typeof field === 'function' || typeof field === 'symbol')) return null
      snapshot[key] = field
    }
    return Object.freeze(snapshot)
  } catch {
    return null
  }
}

function looseDataRecord(value: unknown): Readonly<Record<string, any>> | null {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of Reflect.ownKeys(descriptors)) {
      if (typeof key !== 'string') return null
      const descriptor = descriptors[key]
      if (!descriptor || !('value' in descriptor)) return null
      snapshot[key] = descriptor.value
    }
    return snapshot
  } catch {
    return null
  }
}

function canonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return false
  const milliseconds = Date.parse(value)
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}
