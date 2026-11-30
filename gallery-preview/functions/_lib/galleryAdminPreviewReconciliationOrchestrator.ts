import {
  GalleryAdminPreviewRepositoryError,
  type GalleryAdminPreviewReader,
} from './galleryAdminPreviewRepository.ts'
import {
  classifyClaimProcessing,
  classifyCompleteFailed,
  classifyCompleteReady,
  classifyInitializePending,
  classifyRetirePreview,
  type ClaimProcessingCommand,
  type CompleteFailedCommand,
  type CompleteReadyCommand,
  type GalleryAdminPreviewReadEvidence,
  type GalleryAdminPreviewReconciliationResult,
  type InitializePendingCommand,
  type RetirePreviewCommand,
} from './galleryAdminPreviewReconciliation.ts'

export interface GalleryAdminPreviewReconciliationOrchestrator {
  reconcileInitialize(
    command: Readonly<InitializePendingCommand>,
  ): Promise<GalleryAdminPreviewReconciliationResult>
  reconcileClaim(
    command: Readonly<ClaimProcessingCommand>,
  ): Promise<GalleryAdminPreviewReconciliationResult>
  reconcileReady(
    command: Readonly<CompleteReadyCommand>,
  ): Promise<GalleryAdminPreviewReconciliationResult>
  reconcileFailed(
    command: Readonly<CompleteFailedCommand>,
  ): Promise<GalleryAdminPreviewReconciliationResult>
  reconcileRetire(
    command: Readonly<RetirePreviewCommand>,
  ): Promise<GalleryAdminPreviewReconciliationResult>
}

export class TrustedGalleryAdminPreviewReconciliationOrchestrator
implements GalleryAdminPreviewReconciliationOrchestrator {
  private readonly reader: GalleryAdminPreviewReader

  constructor(reader: GalleryAdminPreviewReader) {
    this.reader = reader
  }

  async reconcileInitialize(
    command: Readonly<InitializePendingCommand>,
  ): Promise<GalleryAdminPreviewReconciliationResult> {
    const snapshot = snapshotInitialize(command)
    if (snapshot === null) return classifyInitializePending(command, INTEGRITY_EVIDENCE)
    return classifyInitializePending(snapshot, await this.readEvidence(snapshot.photoId))
  }

  async reconcileClaim(
    command: Readonly<ClaimProcessingCommand>,
  ): Promise<GalleryAdminPreviewReconciliationResult> {
    const snapshot = snapshotClaim(command)
    if (snapshot === null) return classifyClaimProcessing(command, INTEGRITY_EVIDENCE)
    return classifyClaimProcessing(snapshot, await this.readEvidence(snapshot.photoId))
  }

  async reconcileReady(
    command: Readonly<CompleteReadyCommand>,
  ): Promise<GalleryAdminPreviewReconciliationResult> {
    const snapshot = snapshotReady(command)
    if (snapshot === null) return classifyCompleteReady(command, INTEGRITY_EVIDENCE)
    return classifyCompleteReady(snapshot, await this.readEvidence(snapshot.photoId))
  }

  async reconcileFailed(
    command: Readonly<CompleteFailedCommand>,
  ): Promise<GalleryAdminPreviewReconciliationResult> {
    const snapshot = snapshotFailed(command)
    if (snapshot === null) return classifyCompleteFailed(command, INTEGRITY_EVIDENCE)
    return classifyCompleteFailed(snapshot, await this.readEvidence(snapshot.photoId))
  }

  async reconcileRetire(
    command: Readonly<RetirePreviewCommand>,
  ): Promise<GalleryAdminPreviewReconciliationResult> {
    const snapshot = snapshotRetire(command)
    if (snapshot === null) return classifyRetirePreview(command, INTEGRITY_EVIDENCE)
    return classifyRetirePreview(snapshot, await this.readEvidence(snapshot.photoId))
  }

  private async readEvidence(photoId: string): Promise<GalleryAdminPreviewReadEvidence> {
    try {
      const result = await this.reader.getCurrentPreviewState(photoId)
      return { kind: 'READ_RESULT', result }
    } catch (error) {
      try {
        if (error instanceof GalleryAdminPreviewRepositoryError
          && error.kind === 'DATA_INTEGRITY_FAILURE') {
          return INTEGRITY_EVIDENCE
        }
      } catch {
        return UNAVAILABLE_EVIDENCE
      }
      return UNAVAILABLE_EVIDENCE
    }
  }
}

const INTEGRITY_EVIDENCE = Object.freeze({ kind: 'DATA_INTEGRITY_FAILURE' } as const)
const UNAVAILABLE_EVIDENCE = Object.freeze({ kind: 'READ_UNAVAILABLE' } as const)
const OPTIONAL_EXECUTOR_REPORT = ['executorReport'] as const
const PREVIEW_KEYS = [
  'photoId', 'photoStatus', 'status', 'version', 'attemptId', 'objectKey', 'mimeType',
  'byteLength', 'width', 'height', 'sourceSha256', 'claimedSourceSha256', 'errorCode',
  'createdAt', 'updatedAt', 'completedAt',
] as const
const HISTORY_KEYS = [
  'photoId', 'version', 'attemptId', 'exactObjectKey', 'attemptStatus', 'sourceSha256',
  'claimedSourceSha256', 'putOutcome', 'createdAt', 'updatedAt', 'completedAt',
] as const

function snapshotInitialize(value: unknown): InitializePendingCommand | null {
  return snapshotCommand(value, ['photoId', 'createdAt', 'updatedAt']) as InitializePendingCommand | null
}

function snapshotClaim(value: unknown): ClaimProcessingCommand | null {
  return snapshotCommand(value, [
    'photoId', 'expectedCreatedAt', 'attemptId', 'exactObjectKey',
    'claimedSourceSha256', 'updatedAt',
  ]) as ClaimProcessingCommand | null
}

function snapshotReady(value: unknown): CompleteReadyCommand | null {
  return snapshotCommand(value, [
    'photoId', 'expectedCreatedAt', 'attemptCreatedAt', 'attemptId', 'exactObjectKey',
    'sourceSha256', 'mimeType', 'byteLength', 'width', 'height', 'completedAt', 'updatedAt',
  ]) as CompleteReadyCommand | null
}

function snapshotFailed(value: unknown): CompleteFailedCommand | null {
  return snapshotCommand(value, [
    'photoId', 'expectedCreatedAt', 'attemptCreatedAt', 'attemptId', 'exactObjectKey',
    'errorCode', 'updatedAt',
  ]) as CompleteFailedCommand | null
}

function snapshotRetire(value: unknown): RetirePreviewCommand | null {
  const command = snapshotCommand(value, ['photoId', 'expected', 'updatedAt'], ['expected'])
  if (command === null) return null
  const expected = snapshotCurrentState(command.expected)
  if (expected === null) return null
  return Object.freeze({ ...command, expected }) as unknown as RetirePreviewCommand
}

function snapshotCurrentState(value: unknown): RetirePreviewCommand['expected'] | null {
  const current = snapshotRecord(value, ['revision', 'preview', 'history'], ['preview', 'history'])
  if (current === null) return null
  const preview = snapshotRecord(current.preview, PREVIEW_KEYS)
  if (preview === null) return null
  let history = null
  if (current.history !== null) {
    history = snapshotRecord(current.history, HISTORY_KEYS)
    if (history === null) return null
  }
  return Object.freeze({ ...current, preview, history }) as unknown as RetirePreviewCommand['expected']
}

function snapshotCommand(
  value: unknown,
  requiredKeys: readonly string[],
  nestedKeys: readonly string[] = [],
): Readonly<Record<string, unknown>> | null {
  return snapshotRecord(value, requiredKeys, nestedKeys, OPTIONAL_EXECUTOR_REPORT)
}

function snapshotRecord(
  value: unknown,
  requiredKeys: readonly string[],
  nestedKeys: readonly string[] = [],
  optionalKeys: readonly string[] = [],
): Readonly<Record<string, unknown>> | null {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const keys = Reflect.ownKeys(value)
    if (keys.some((key) => typeof key !== 'string')) return null
    const stringKeys = keys as string[]
    const allowedKeys = [...requiredKeys, ...optionalKeys]
    if (stringKeys.length < requiredKeys.length || stringKeys.length > allowedKeys.length
      || requiredKeys.some((key) => !stringKeys.includes(key))
      || stringKeys.some((key) => !allowedKeys.includes(key))) return null
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of stringKeys) {
      const descriptor = descriptors[key]
      if (!descriptor || descriptor.enumerable !== true
        || !Object.prototype.hasOwnProperty.call(descriptor, 'value')
        || typeof descriptor.get === 'function' || typeof descriptor.set === 'function') return null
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
