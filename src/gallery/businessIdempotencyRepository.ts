import type { GalleryAuditEvent } from './types.ts'
import type { StoredGalleryPhoto, StoredGallerySubmission } from './serviceTypes.ts'

export type GalleryBusinessOperation = 'create-draft' | 'upload-photo' | 'finalize-submission'

export interface BusinessOperationIdentity {
  operation: GalleryBusinessOperation
  scopeId: string
  idempotencyKeyDigest: string
  requestHash: string
}

export interface CreateDraftReplayMetadata {
  submission: StoredGallerySubmission
  tokenKeyVersion: string
  tokenExpiresAt: string
  ledgerExpiresAt: string
}

export interface CommitCreateDraftCommand {
  identity: BusinessOperationIdentity
  submission: StoredGallerySubmission
  audit: GalleryAuditEvent
  tokenKeyVersion: string
  tokenExpiresAt: string
  ledgerExpiresAt: string
}

export type CreateDraftResult =
  | { kind: 'CREATED'; replay: CreateDraftReplayMetadata }
  | { kind: 'REPLAY'; replay: CreateDraftReplayMetadata }
  | { kind: 'CONFLICT' }
  | { kind: 'RECOVERY_REQUIRED' }
  | { kind: 'EXPIRED' }
  | { kind: 'INVALID_STATE' }
  | { kind: 'NOT_FOUND' }

export interface ClaimUploadAttemptCommand {
  identity: BusinessOperationIdentity
  submissionId: string
  attemptId: string
  ownerId: string
  /** @deprecated Time is supplied by the trusted repository clock. */
  now?: string
  leaseExpiresAt: string
  exactObjectKey: string
}

export interface UploadAttemptLease {
  attemptId: string
  generation: number
  ownerId: string
  leaseExpiresAt: string
  exactObjectKey: string
}

export type ClaimUploadAttemptResult =
  | { kind: 'CLAIMED'; lease: UploadAttemptLease }
  | { kind: 'REPLAY'; photo: StoredGalleryPhoto }
  | { kind: 'CONFLICT' }
  | { kind: 'PENDING'; leaseExpiresAt: string }
  | { kind: 'RECOVERY_REQUIRED' }
  | { kind: 'QUARANTINED' }
  | { kind: 'EXPIRED' }
  | { kind: 'INVALID_STATE' }

export interface RecordUploadPutOutcomeCommand {
  identity: BusinessOperationIdentity
  attemptId: string
  ownerId: string
  generation: number
  outcome: 'STORED' | 'AMBIGUOUS' | 'FAILED'
}

export type RecordUploadPutOutcomeResult =
  | { kind: 'RECORDED' }
  | { kind: 'STALE' }
  | { kind: 'QUARANTINED' }
  | { kind: 'INVALID_STATE' }

export interface CommitUploadedPhotoCommand {
  identity: BusinessOperationIdentity
  attemptId: string
  ownerId: string
  generation: number
  expectedSubmissionRevision: number
  photo: StoredGalleryPhoto
  audit: GalleryAuditEvent
}

export type CommitUploadedPhotoResult =
  | { kind: 'CREATED'; photo: StoredGalleryPhoto }
  | { kind: 'REPLAY'; photo: StoredGalleryPhoto }
  | { kind: 'CONFLICT' }
  | { kind: 'STALE' }
  | { kind: 'CAS_FAILED' }
  | { kind: 'RECOVERY_REQUIRED' }
  | { kind: 'QUARANTINED' }
  | { kind: 'EXPIRED' }
  | { kind: 'INVALID_STATE' }

export type UploadReadResult =
  | { kind: 'REPLAY'; photo: StoredGalleryPhoto }
  | { kind: 'PENDING'; lease: UploadAttemptLease }
  | { kind: 'RECOVERY_REQUIRED' }
  | { kind: 'QUARANTINED' }
  | { kind: 'EXPIRED' }
  | { kind: 'INVALID_STATE' }
  | { kind: 'NOT_FOUND' }

export interface QuarantineUploadAttemptCommand {
  identity: BusinessOperationIdentity
  attemptId: string
  ownerId: string
  generation: number
}

export type QuarantineUploadResult =
  | { kind: 'QUARANTINED' }
  | { kind: 'STALE' }
  | { kind: 'INVALID_STATE' }

export interface FinalizeSubmissionCommand {
  identity: BusinessOperationIdentity
  submissionId: string
  expectedRevision: number
  photoIds: readonly string[]
  presentedTokenHash: string
  mutationId: string
  audit: GalleryAuditEvent
  finalizedAt: string
}

export type FinalizeSubmissionResult =
  | { kind: 'FINALIZED'; submission: StoredGallerySubmission }
  | { kind: 'REPLAY_CANDIDATE'; submission: StoredGallerySubmission; authorizationRequired: 'UPLOAD_TOKEN_REPLAY_ONLY' }
  | { kind: 'CONFLICT' }
  | { kind: 'CAS_FAILED' }
  | { kind: 'ALREADY_FINALIZED' }
  | { kind: 'RECOVERY_REQUIRED' }
  | { kind: 'EXPIRED' }
  | { kind: 'INVALID_STATE' }

export type FinalizeReadResult =
  | { kind: 'REPLAY_CANDIDATE'; submission: StoredGallerySubmission; authorizationRequired: 'UPLOAD_TOKEN_REPLAY_ONLY' }
  | { kind: 'RECOVERY_REQUIRED' }
  | { kind: 'EXPIRED' }
  | { kind: 'INVALID_STATE' }
  | { kind: 'NOT_FOUND' }

export interface ClaimCleanupCommand {
  identity: BusinessOperationIdentity
  attemptId: string
  exactObjectKey: string
  ownerId: string
  /** @deprecated Time is supplied by the trusted repository clock. */
  now?: string
  leaseExpiresAt: string
}

export type ClaimCleanupResult =
  | { kind: 'CLAIMED'; generation: number; ownerId: string; exactObjectKey: string }
  | { kind: 'PENDING'; leaseExpiresAt: string }
  | { kind: 'STALE' }
  | { kind: 'QUARANTINED' }
  | { kind: 'INVALID_STATE' }

export interface CompleteCleanupCommand {
  identity: BusinessOperationIdentity
  attemptId: string
  exactObjectKey: string
  ownerId: string
  generation: number
  deleteOutcome: 'DELETED' | 'AMBIGUOUS'
}

export type CompleteCleanupResult =
  | { kind: 'COMPLETED' }
  | { kind: 'REPLAY' }
  | { kind: 'STALE' }
  | { kind: 'EXPIRED' }
  | { kind: 'RECOVERY_REQUIRED' }
  | { kind: 'QUARANTINED' }
  | { kind: 'INVALID_STATE' }

export interface AuthorizeCleanupDeleteCommand {
  identity: BusinessOperationIdentity
  attemptId: string
  exactObjectKey: string
  cleanupOwnerId: string
  cleanupGeneration: number
  /** @deprecated Time is supplied by the trusted repository clock. */
  now?: string
}

export type AuthorizeCleanupDeleteResult =
  | { kind: 'AUTHORIZED'; exactObjectKey: string }
  | { kind: 'STALE' }
  | { kind: 'EXPIRED' }
  | { kind: 'QUARANTINED' }
  | { kind: 'INVALID_STATE' }

export type GalleryBusinessIdempotencyRepositoryErrorKind =
  | 'DEFINITELY_NOT_COMMITTED'
  | 'AMBIGUOUS_COMMIT'
  | 'DATA_INTEGRITY_FAILURE'

export class GalleryBusinessIdempotencyRepositoryError extends Error {
  readonly kind: GalleryBusinessIdempotencyRepositoryErrorKind

  constructor(kind: GalleryBusinessIdempotencyRepositoryErrorKind) {
    super('Gallery business idempotency repository operation failed')
    this.name = 'GalleryBusinessIdempotencyRepositoryError'
    this.kind = kind
  }
}

/**
 * Trusted server-side clock. HTTP input must never implement this dependency.
 * A per-instance monotonic floor is sufficient only for a local fake; a D1
 * adapter must use persisted fencing/database conditions because Worker memory
 * is neither global nor durable.
 */
export interface GalleryBusinessIdempotencyClock {
  now(): Date
}

export interface GalleryBusinessIdempotencyRepository {
  commitCreateDraft(command: CommitCreateDraftCommand): Promise<CreateDraftResult>
  readCreateDraftOutcome(identity: BusinessOperationIdentity): Promise<CreateDraftResult>
  claimUploadAttempt(command: ClaimUploadAttemptCommand): Promise<ClaimUploadAttemptResult>
  recordUploadPutOutcome(command: RecordUploadPutOutcomeCommand): Promise<RecordUploadPutOutcomeResult>
  commitUploadedPhoto(command: CommitUploadedPhotoCommand): Promise<CommitUploadedPhotoResult>
  readUploadOutcome(identity: BusinessOperationIdentity): Promise<UploadReadResult>
  quarantineUploadAttempt(command: QuarantineUploadAttemptCommand): Promise<QuarantineUploadResult>
  finalizeSubmission(command: FinalizeSubmissionCommand): Promise<FinalizeSubmissionResult>
  readFinalizeOutcome(identity: BusinessOperationIdentity): Promise<FinalizeReadResult>
  claimCleanup(command: ClaimCleanupCommand): Promise<ClaimCleanupResult>
  /** Persists an internal, generation-bound authorization; no client proof is accepted. */
  authorizeCleanupDelete(command: AuthorizeCleanupDeleteCommand): Promise<AuthorizeCleanupDeleteResult>
  /** Requires the matching internal authorization and revalidates cleanup eligibility. */
  completeCleanup(command: CompleteCleanupCommand): Promise<CompleteCleanupResult>
}
