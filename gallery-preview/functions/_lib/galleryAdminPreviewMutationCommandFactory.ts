import {
  buildGalleryAdminPreviewObjectKey,
  isCanonicalGalleryAdminPreviewAttemptId,
  isCanonicalGalleryPhotoId,
} from './galleryAdminPreviewModel.ts'
import {
  GalleryAdminPreviewRepositoryError,
  type GalleryAdminPreviewCurrentState,
  type GalleryPhotoStatus,
  type GalleryAdminPreviewReader,
  type GetCurrentPreviewStateResult,
  type GetPendingPhotoForPreviewResult,
} from './galleryAdminPreviewRepository.ts'
import {
  classifyClaimProcessing,
  classifyCompleteFailed,
  classifyInitializePending,
  classifyRetirePreview,
  type ClaimProcessingCommand,
  type CompleteFailedCommand,
  type InitializePendingCommand,
  type RetirePreviewCommand,
} from './galleryAdminPreviewReconciliation.ts'

export type GalleryAdminPreviewMutationCommandFactoryErrorKind =
  | 'NOT_ELIGIBLE'
  | 'DATA_INTEGRITY_FAILURE'
  | 'READ_UNAVAILABLE'

export class GalleryAdminPreviewMutationCommandFactoryError extends Error {
  readonly kind: GalleryAdminPreviewMutationCommandFactoryErrorKind
  readonly cause: unknown

  constructor(kind: GalleryAdminPreviewMutationCommandFactoryErrorKind, cause: unknown = null) {
    super('Gallery admin preview mutation command construction failed.')
    this.name = 'GalleryAdminPreviewMutationCommandFactoryError'
    this.kind = kind
    this.cause = cause
  }
}

export interface GalleryAdminPreviewMutationCommandFactoryDependencies {
  readonly reader: GalleryAdminPreviewReader
  readonly now: () => string
  readonly createAttemptId: () => string
}

export interface GalleryAdminPreviewMutationCommandFactory {
  createInitialize(photoId: string): Promise<Readonly<InitializePendingCommand>>
  createClaim(photoId: string): Promise<Readonly<ClaimProcessingCommand>>
  createFailed(photoId: string): Promise<Readonly<CompleteFailedCommand>>
  createRetire(photoId: string): Promise<Readonly<RetirePreviewCommand>>
}

export class TrustedGalleryAdminPreviewMutationCommandFactory
implements GalleryAdminPreviewMutationCommandFactory {
  private readonly reader: GalleryAdminPreviewReader
  private readonly now: () => string
  private readonly createAttemptId: () => string

  constructor(dependencies: GalleryAdminPreviewMutationCommandFactoryDependencies) {
    const snapshot = snapshotRecord(
      dependencies,
      ['reader', 'now', 'createAttemptId'],
      ['reader', 'now', 'createAttemptId'],
    )
    if (snapshot.reader === null || typeof snapshot.reader !== 'object'
      || typeof snapshot.now !== 'function' || typeof snapshot.createAttemptId !== 'function') integrity()
    this.reader = snapshot.reader as GalleryAdminPreviewReader
    this.now = snapshot.now as () => string
    this.createAttemptId = snapshot.createAttemptId as () => string
  }

  async createInitialize(photoId: string): Promise<Readonly<InitializePendingCommand>> {
    validatePhotoId(photoId)
    const pending = await this.readPending(photoId)
    if (pending.kind !== 'FOUND' || pending.current !== null) notEligible()
    const timestamp = this.trustedTimestamp()
    const command = immutableCommand({
      photoId, createdAt: timestamp, updatedAt: timestamp,
    }) as unknown as InitializePendingCommand
    assertCompatible(classifyInitializePending(command, readEvidence(pending.current)))
    return command
  }

  async createClaim(photoId: string): Promise<Readonly<ClaimProcessingCommand>> {
    validatePhotoId(photoId)
    const pending = await this.readPending(photoId)
    if (pending.kind !== 'FOUND' || pending.current === null) notEligible()
    const current = snapshotCurrentState(pending.current)
    if (current.preview.status !== 'PENDING' || current.revision !== 0
      || current.history !== null || current.preview.version !== 1) notEligible()
    const attemptId = this.trustedAttemptId()
    const updatedAt = this.trustedTimestampAtOrAfter(current.preview.updatedAt)
    const command = immutableCommand({
      photoId,
      expectedCreatedAt: current.preview.createdAt,
      attemptId,
      exactObjectKey: buildGalleryAdminPreviewObjectKey(photoId, 2, attemptId),
      claimedSourceSha256: pending.source.originalSha256,
      updatedAt,
    }) as unknown as ClaimProcessingCommand
    assertCompatible(classifyClaimProcessing(command, readEvidence(current)))
    return command
  }

  async createFailed(
    photoId: string,
  ): Promise<Readonly<CompleteFailedCommand>> {
    validatePhotoId(photoId)
    const result = await this.readCurrent(photoId)
    if (result.kind !== 'FOUND' || result.current === null) notEligible()
    const current = snapshotCurrentState(result.current)
    if (current.preview.status !== 'PROCESSING' || current.revision !== 1
      || current.history === null || current.preview.attemptId === null
      || current.preview.objectKey === null) notEligible()
    const command = immutableCommand({
      photoId,
      expectedCreatedAt: current.preview.createdAt,
      attemptCreatedAt: current.history.createdAt,
      attemptId: current.preview.attemptId,
      exactObjectKey: current.preview.objectKey,
      errorCode: 'PROCESSING_FAILED',
      updatedAt: this.trustedTimestampAtOrAfter(current.preview.updatedAt),
    }) as unknown as CompleteFailedCommand
    assertCompatible(classifyCompleteFailed(command, readEvidence(current, result.photoStatus)))
    return command
  }

  async createRetire(photoId: string): Promise<Readonly<RetirePreviewCommand>> {
    validatePhotoId(photoId)
    const result = await this.readCurrent(photoId)
    if (result.kind !== 'FOUND' || result.current === null) notEligible()
    const expected = snapshotCurrentState(result.current)
    if (expected.preview.status === 'RETIRED') notEligible()
    const command = immutableCommand({
      photoId,
      expected,
      updatedAt: this.trustedTimestamp(),
    }, ['expected']) as unknown as RetirePreviewCommand
    assertCompatible(classifyRetirePreview(
      command,
      readEvidence(expected, result.photoStatus),
    ))
    return command
  }

  private trustedTimestamp(): string {
    let value: unknown
    try {
      value = this.now()
    } catch (cause) {
      integrity(cause)
    }
    if (!canonicalTimestamp(value)) integrity()
    return value
  }

  private trustedAttemptId(): string {
    let value: unknown
    try {
      value = this.createAttemptId()
    } catch (cause) {
      integrity(cause)
    }
    if (!isCanonicalGalleryAdminPreviewAttemptId(value)) integrity()
    return value
  }

  private trustedTimestampAtOrAfter(minimum: string): string {
    const value = this.trustedTimestamp()
    if (value < minimum) integrity()
    return value
  }

  private async readPending(photoId: string) {
    let result: unknown
    try {
      result = await this.reader.getPendingPhotoForPreview(photoId)
    } catch (cause) {
      mapReadError(cause)
    }
    return snapshotPendingResult(result, photoId)
  }

  private async readCurrent(photoId: string): Promise<GetCurrentPreviewStateResult> {
    let result: unknown
    try {
      result = await this.reader.getCurrentPreviewState(photoId)
    } catch (cause) {
      mapReadError(cause)
    }
    return snapshotCurrentResult(result, photoId)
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

function snapshotCurrentState(value: unknown): GalleryAdminPreviewCurrentState {
  const current = snapshotRecord(value, ['revision', 'preview', 'history'], ['preview', 'history'])
  const preview = snapshotRecord(current.preview, PREVIEW_KEYS)
  const history = current.history === null ? null : snapshotRecord(current.history, HISTORY_KEYS)
  return immutableCommand(
    { revision: current.revision, preview, history },
    ['preview', 'history'],
  ) as unknown as GalleryAdminPreviewCurrentState
}

function snapshotPendingResult(value: unknown, photoId: string): GetPendingPhotoForPreviewResult {
  const kind = snapshotKind(value)
  if (kind === 'NOT_FOUND_OR_NOT_ELIGIBLE') {
    const result = snapshotRecord(value, ['kind'])
    if (result.kind !== kind) integrity()
    return Object.freeze({ kind })
  }
  const result = snapshotRecord(value, ['kind', 'source', 'current'], ['source', 'current'])
  if (result.kind !== 'FOUND') integrity()
  const source = snapshotRecord(result.source, [
    'photoId', 'photoStatus', 'originalObjectKey', 'originalSha256', 'originalMimeType',
  ])
  if (source.photoId !== photoId || source.photoStatus !== 'pending'
    || typeof source.originalObjectKey !== 'string' || source.originalObjectKey.length < 1
    || typeof source.originalSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(source.originalSha256)
    || !['image/jpeg', 'image/png', 'image/webp'].includes(String(source.originalMimeType))) integrity()
  const current = result.current === null ? null : snapshotCurrentState(result.current)
  return Object.freeze({
    kind: 'FOUND', source, current,
  }) as unknown as GetPendingPhotoForPreviewResult
}

function snapshotCurrentResult(value: unknown, photoId: string): GetCurrentPreviewStateResult {
  const kind = snapshotKind(value)
  if (kind === 'NOT_FOUND_OR_NOT_ELIGIBLE') {
    const result = snapshotRecord(value, ['kind'])
    if (result.kind !== kind) integrity()
    return Object.freeze({ kind })
  }
  const result = snapshotRecord(value, ['kind', 'photoStatus', 'current'], ['current'])
  if (result.kind !== 'FOUND' || !isPhotoStatus(result.photoStatus)) integrity()
  const current = result.current === null ? null : snapshotCurrentState(result.current)
  if (current !== null && current.preview.photoId !== photoId) integrity()
  return Object.freeze({ kind: 'FOUND', photoStatus: result.photoStatus, current })
}

function snapshotKind(value: unknown): string {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) integrity()
    const descriptor = Object.getOwnPropertyDescriptor(value, 'kind')
    if (!descriptor || descriptor.enumerable !== true
      || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) integrity()
    if (descriptor.value === 'FOUND' || descriptor.value === 'NOT_FOUND_OR_NOT_ELIGIBLE') {
      return descriptor.value
    }
    integrity()
  } catch (cause) {
    integrity(cause)
  }
}

function snapshotRecord(
  value: unknown,
  requiredKeys: readonly string[],
  nestedKeys: readonly string[] = [],
): Readonly<Record<string, unknown>> {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) integrity()
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) integrity()
    const keys = Reflect.ownKeys(value)
    if (keys.length !== requiredKeys.length || keys.some((key) => typeof key !== 'string')
      || requiredKeys.some((key) => !keys.includes(key))) integrity()
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of requiredKeys) {
      const descriptor = descriptors[key]
      if (!descriptor || descriptor.enumerable !== true
        || !Object.prototype.hasOwnProperty.call(descriptor, 'value')
        || typeof descriptor.get === 'function' || typeof descriptor.set === 'function') integrity()
      const field = descriptor.value
      if (!nestedKeys.includes(key) && field !== null
        && (typeof field === 'object' || typeof field === 'function' || typeof field === 'symbol')) integrity()
      snapshot[key] = field
    }
    return Object.freeze(snapshot)
  } catch (cause) {
    integrity(cause)
  }
}

function immutableCommand(
  fields: Record<string, unknown>,
  nestedKeys: readonly string[] = [],
): Readonly<Record<string, unknown>> {
  return snapshotRecord(fields, Object.keys(fields), nestedKeys)
}

function readEvidence(
  current: GalleryAdminPreviewCurrentState | null,
  photoStatus: GalleryPhotoStatus = 'pending',
) {
  return Object.freeze({
    kind: 'READ_RESULT' as const,
    result: Object.freeze({ kind: 'FOUND' as const, photoStatus, current }),
  })
}

function isPhotoStatus(value: unknown): value is GalleryPhotoStatus {
  return typeof value === 'string' && [
    'uploading', 'pending', 'processing', 'approved', 'rejected', 'hidden',
    'processing_failed', 'deleting', 'deleted',
  ].includes(value)
}

function assertCompatible(result: {
  readonly decision: string
  readonly safeRetry: string
}): void {
  if (result.decision !== 'STILL_AMBIGUOUS' || result.safeRetry !== 'FORBIDDEN') integrity()
}

function validatePhotoId(photoId: unknown): asserts photoId is string {
  if (!isCanonicalGalleryPhotoId(photoId)) integrity()
}

function canonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return false
  const milliseconds = Date.parse(value)
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value
}

function mapReadError(cause: unknown): never {
  let dataIntegrityFailure = false
  try {
    dataIntegrityFailure = cause instanceof GalleryAdminPreviewRepositoryError
      && cause.kind === 'DATA_INTEGRITY_FAILURE'
  } catch {
    throw new GalleryAdminPreviewMutationCommandFactoryError('READ_UNAVAILABLE')
  }
  if (dataIntegrityFailure) integrity(cause)
  throw new GalleryAdminPreviewMutationCommandFactoryError('READ_UNAVAILABLE', cause)
}

function notEligible(): never {
  throw new GalleryAdminPreviewMutationCommandFactoryError('NOT_ELIGIBLE')
}

function integrity(cause: unknown = null): never {
  throw new GalleryAdminPreviewMutationCommandFactoryError('DATA_INTEGRITY_FAILURE', cause)
}
