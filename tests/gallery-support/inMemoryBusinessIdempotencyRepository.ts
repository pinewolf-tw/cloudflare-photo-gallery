import {
  GalleryBusinessIdempotencyRepositoryError,
  type AuthorizeCleanupDeleteCommand,
  type AuthorizeCleanupDeleteResult,
  type BusinessOperationIdentity,
  type ClaimCleanupCommand,
  type ClaimCleanupResult,
  type ClaimUploadAttemptCommand,
  type ClaimUploadAttemptResult,
  type CommitCreateDraftCommand,
  type CommitUploadedPhotoCommand,
  type CompleteCleanupCommand,
  type CompleteCleanupResult,
  type CreateDraftResult,
  type FinalizeReadResult,
  type FinalizeSubmissionCommand,
  type FinalizeSubmissionResult,
  type GalleryBusinessIdempotencyRepository,
  type GalleryBusinessIdempotencyClock,
  type QuarantineUploadAttemptCommand,
  type QuarantineUploadResult,
  type RecordUploadPutOutcomeCommand,
  type RecordUploadPutOutcomeResult,
  type UploadAttemptLease,
  type UploadReadResult,
} from '../../src/gallery/businessIdempotencyRepository.ts'
import type { GalleryAuditEvent } from '../../src/gallery/types.ts'
import type { StoredGalleryPhoto, StoredGallerySubmission } from '../../src/gallery/serviceTypes.ts'

export type InMemoryBusinessFault =
  | 'BEFORE_COMMIT'
  | 'COMMIT_THEN_THROW'
  | 'CAS_ZERO_ROW'
  | 'STALE_OWNER'
  | 'QUARANTINED'
  | 'LEASE_EXPIRED'

type UploadAttempt = UploadAttemptLease & {
  putOutcome: 'NONE' | 'STORED' | 'AMBIGUOUS' | 'FAILED'
  status: 'CLAIMED' | 'QUARANTINED' | 'WINNER'
}

type Ledger = {
  identity: BusinessOperationIdentity
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'QUARANTINED'
  createReplay?: Extract<CreateDraftResult, { kind: 'CREATED' }>['replay']
  photoId?: string
  submissionId?: string
  mutationId?: string
  attempts: UploadAttempt[]
}

type Cleanup = {
  exactObjectKey: string
  ownerId: string
  generation: number
  leaseExpiresAt: string
  status: 'CLAIMED' | 'COMPLETED'
  deleteAuthorizedAt?: string
}

type State = {
  ledgers: Map<string, Ledger>
  submissions: Map<string, StoredGallerySubmission>
  photos: Map<string, StoredGalleryPhoto>
  audits: Map<string, GalleryAuditEvent>
  cleanup: Map<string, Cleanup>
}

const EMPTY_STATE = (): State => ({
  ledgers: new Map(), submissions: new Map(), photos: new Map(), audits: new Map(), cleanup: new Map(),
})

export class InMemoryBusinessIdempotencyRepository implements GalleryBusinessIdempotencyRepository {
  #state = EMPTY_STATE()
  #fault: InMemoryBusinessFault | null = null
  readonly #clock: GalleryBusinessIdempotencyClock
  #maximumObservedTime = -1

  constructor(clock: GalleryBusinessIdempotencyClock = { now: () => new Date() }) { this.#clock = clock }

  injectFault(fault: InMemoryBusinessFault): void { this.#fault = fault }
  seedSubmission(value: StoredGallerySubmission): void { this.#state.submissions.set(value.id, structuredClone(value)) }
  seedPhoto(value: StoredGalleryPhoto): void {
    if ([...this.#state.cleanup.values()].some((claim) => claim.status === 'CLAIMED' && claim.exactObjectKey === value.originalObjectKey)) integrity()
    this.#state.photos.set(value.id, structuredClone(value))
  }
  snapshot(): State { return structuredClone(this.#state) }

  async commitCreateDraft(command: CommitCreateDraftCommand): Promise<CreateDraftResult> {
    validateIdentity(command.identity, 'create-draft')
    const now = this.#trustedNow()
    validateTokenKeyVersion(command.tokenKeyVersion)
    validateTimestamp(command.tokenExpiresAt)
    validateTimestamp(command.ledgerExpiresAt)
    if (Date.parse(command.tokenExpiresAt) <= Date.parse(now)
      || Date.parse(command.ledgerExpiresAt) < Date.parse(command.tokenExpiresAt)) integrity()
    const existing = this.#lookup(command.identity)
    if (existing) return this.#createExisting(existing, command.identity, now)
    return this.#atomic((state) => {
      if (state.submissions.has(command.submission.id) || state.audits.has(command.audit.id)) integrity()
      const replay = {
        submission: structuredClone(command.submission), tokenKeyVersion: command.tokenKeyVersion,
        tokenExpiresAt: command.tokenExpiresAt, ledgerExpiresAt: command.ledgerExpiresAt,
      }
      state.submissions.set(command.submission.id, structuredClone(command.submission))
      state.audits.set(command.audit.id, structuredClone(command.audit))
      state.ledgers.set(identityKey(command.identity), {
        identity: structuredClone(command.identity), status: 'SUCCEEDED', createReplay: replay,
        submissionId: command.submission.id, attempts: [],
      })
      return { kind: 'CREATED', replay } as const
    })
  }

  async readCreateDraftOutcome(identity: BusinessOperationIdentity): Promise<CreateDraftResult> {
    validateIdentity(identity, 'create-draft')
    const now = this.#trustedNow()
    const ledger = this.#lookup(identity)
    if (!ledger) return { kind: 'NOT_FOUND' }
    return this.#createExisting(ledger, identity, now)
  }

  async claimUploadAttempt(command: ClaimUploadAttemptCommand): Promise<ClaimUploadAttemptResult> {
    validateIdentity(command.identity, 'upload-photo')
    validateSubmissionScope(command.identity, command.submissionId)
    validateLegacyNow(command.now)
    const now = this.#trustedNow()
    validateLease(now, command.leaseExpiresAt)
    if (!this.#state.submissions.has(command.submissionId) || command.attemptId.length === 0 || command.ownerId.length === 0 || command.exactObjectKey.length === 0) integrity()
    const existing = this.#lookup(command.identity)
    if (existing && existing.identity.requestHash !== command.identity.requestHash) return { kind: 'CONFLICT' }
    if (existing?.status === 'SUCCEEDED') return { kind: 'REPLAY', photo: this.#requiredPhoto(existing.photoId) }
    if (existing?.status === 'QUARANTINED') return { kind: 'QUARANTINED' }
    const current = existing?.attempts.at(-1)
    const forcedExpired = this.#takeFault('LEASE_EXPIRED')
    if (current && !forcedExpired && Date.parse(now) < Date.parse(current.leaseExpiresAt)) {
      return { kind: 'PENDING', leaseExpiresAt: current.leaseExpiresAt }
    }
    if (current && current.ownerId === command.ownerId) return { kind: 'INVALID_STATE' }
    if (existing && existing.submissionId !== command.submissionId) return { kind: 'INVALID_STATE' }
    if (existing?.attempts.some((attempt) => attempt.exactObjectKey === command.exactObjectKey || attempt.attemptId === command.attemptId)) return { kind: 'INVALID_STATE' }
    return this.#atomic((state) => {
      const key = identityKey(command.identity)
      const ledger = state.ledgers.get(key) ?? {
        identity: structuredClone(command.identity), status: 'PENDING' as const,
        submissionId: command.submissionId, attempts: [],
      }
      const lease: UploadAttempt = {
        attemptId: command.attemptId, generation: (ledger.attempts.at(-1)?.generation ?? 0) + 1,
        ownerId: command.ownerId, leaseExpiresAt: command.leaseExpiresAt,
        exactObjectKey: command.exactObjectKey, putOutcome: 'NONE', status: 'CLAIMED',
      }
      ledger.attempts.push(lease)
      state.ledgers.set(key, ledger)
      return { kind: 'CLAIMED', lease: publicLease(lease) } as const
    })
  }

  async recordUploadPutOutcome(command: RecordUploadPutOutcomeCommand): Promise<RecordUploadPutOutcomeResult> {
    validateIdentity(command.identity, 'upload-photo')
    return this.#atomic((state) => {
      const ledger = state.ledgers.get(identityKey(command.identity))
      if (!ledger || ledger.identity.requestHash !== command.identity.requestHash) return { kind: 'INVALID_STATE' } as const
      const attempt = ledger.attempts.find((item) => item.attemptId === command.attemptId && item.generation === command.generation)
      if (!attempt || attempt.ownerId !== command.ownerId || this.#takeFault('STALE_OWNER')) return { kind: 'STALE' } as const
      if (attempt.status === 'QUARANTINED') return { kind: 'QUARANTINED' } as const
      const cleanup = state.cleanup.get(cleanupKey(command.identity, command.attemptId))
      if (cleanup?.status === 'CLAIMED' && command.outcome !== attempt.putOutcome) {
        if (command.outcome === 'AMBIGUOUS') {
          cleanup.deleteAuthorizedAt = undefined
          attempt.putOutcome = 'AMBIGUOUS'
          attempt.status = 'QUARANTINED'
          ledger.status = 'QUARANTINED'
          return { kind: 'QUARANTINED' } as const
        }
        return { kind: 'INVALID_STATE' } as const
      }
      attempt.putOutcome = command.outcome
      return { kind: 'RECORDED' } as const
    })
  }

  async commitUploadedPhoto(command: CommitUploadedPhotoCommand): Promise<import('../../src/gallery/businessIdempotencyRepository.ts').CommitUploadedPhotoResult> {
    validateIdentity(command.identity, 'upload-photo')
    validateSubmissionScope(command.identity, command.photo.submissionId)
    validatePhotoId(command.photo.id)
    if (command.audit.action !== 'photo.uploaded' || command.audit.submissionId !== command.photo.submissionId || command.audit.photoId !== command.photo.id) integrity()
    const existing = this.#lookup(command.identity)
    if (!existing) return { kind: 'INVALID_STATE' }
    if (existing.identity.requestHash !== command.identity.requestHash) return { kind: 'CONFLICT' }
    if (existing.status === 'SUCCEEDED') return { kind: 'REPLAY', photo: this.#requiredPhoto(existing.photoId) }
    if (existing.status === 'QUARANTINED') return { kind: 'QUARANTINED' }
    if (this.#takeFault('QUARANTINED')) {
      return this.#atomic((state) => {
        const ledger = state.ledgers.get(identityKey(command.identity))
        const current = ledger?.attempts.at(-1)
        if (!ledger || !current) integrity()
        current.status = 'QUARANTINED'
        ledger.status = 'QUARANTINED'
        return { kind: 'QUARANTINED' } as const
      })
    }
    return this.#atomic((state) => {
      const ledger = state.ledgers.get(identityKey(command.identity))
      if (!ledger || ledger.submissionId !== command.photo.submissionId) integrity()
      const current = ledger.attempts.at(-1)
      if (!current || current.attemptId !== command.attemptId || current.generation !== command.generation ||
          current.ownerId !== command.ownerId || this.#takeFault('STALE_OWNER')) return { kind: 'STALE' } as const
      if (current.putOutcome !== 'STORED' || current.exactObjectKey !== command.photo.originalObjectKey) return { kind: 'INVALID_STATE' } as const
      if ([...state.cleanup.values()].some((claim) => claim.status === 'CLAIMED' && claim.exactObjectKey === command.photo.originalObjectKey)) return { kind: 'INVALID_STATE' } as const
      const submission = state.submissions.get(command.photo.submissionId)
      if (!submission) return { kind: 'INVALID_STATE' } as const
      if (submission.revision !== command.expectedSubmissionRevision || this.#takeFault('CAS_ZERO_ROW')) return { kind: 'CAS_FAILED' } as const
      if (state.photos.has(command.photo.id) || state.audits.has(command.audit.id)) integrity()
      current.status = 'WINNER'
      ledger.status = 'SUCCEEDED'; ledger.photoId = command.photo.id
      state.photos.set(command.photo.id, structuredClone(command.photo))
      state.audits.set(command.audit.id, structuredClone(command.audit))
      state.submissions.set(submission.id, { ...submission, revision: submission.revision + 1,
        photoCount: submission.photoCount + 1, totalBytes: submission.totalBytes + command.photo.originalBytes })
      return { kind: 'CREATED', photo: structuredClone(command.photo) } as const
    })
  }

  async readUploadOutcome(identity: BusinessOperationIdentity): Promise<UploadReadResult> {
    validateIdentity(identity, 'upload-photo')
    const ledger = this.#lookup(identity)
    if (!ledger) return { kind: 'NOT_FOUND' }
    if (ledger.identity.requestHash !== identity.requestHash) return { kind: 'INVALID_STATE' }
    if (ledger.status === 'SUCCEEDED') return { kind: 'REPLAY', photo: this.#requiredPhoto(ledger.photoId) }
    if (ledger.status === 'QUARANTINED') return { kind: 'QUARANTINED' }
    const attempt = ledger.attempts.at(-1)
    return attempt ? { kind: 'PENDING', lease: publicLease(attempt) } : { kind: 'RECOVERY_REQUIRED' }
  }

  async quarantineUploadAttempt(command: QuarantineUploadAttemptCommand): Promise<QuarantineUploadResult> {
    validateIdentity(command.identity, 'upload-photo')
    return this.#atomic((state) => {
      const ledger = state.ledgers.get(identityKey(command.identity)); const current = ledger?.attempts.at(-1)
      if (!ledger || !current) return { kind: 'INVALID_STATE' } as const
      if (current.attemptId !== command.attemptId || current.ownerId !== command.ownerId || current.generation !== command.generation) return { kind: 'STALE' } as const
      const cleanup = state.cleanup.get(cleanupKey(command.identity, command.attemptId))
      if (cleanup?.exactObjectKey === current.exactObjectKey) cleanup.deleteAuthorizedAt = undefined
      current.status = 'QUARANTINED'; ledger.status = 'QUARANTINED'
      return { kind: 'QUARANTINED' } as const
    })
  }

  async finalizeSubmission(command: FinalizeSubmissionCommand): Promise<FinalizeSubmissionResult> {
    validateIdentity(command.identity, 'finalize-submission')
    validateSubmissionScope(command.identity, command.submissionId)
    validateMutationId(command.mutationId)
    validateTimestamp(command.finalizedAt)
    if (!isSortedUnique(command.photoIds) || !command.photoIds.every(isCanonicalPhotoId)) return { kind: 'INVALID_STATE' }
    if (command.audit.action !== 'submission.finalized' || command.audit.submissionId !== command.submissionId || command.audit.photoId !== null) integrity()
    const existing = this.#lookup(command.identity)
    if (existing && existing.identity.requestHash !== command.identity.requestHash) return { kind: 'CONFLICT' }
    if (existing?.status === 'SUCCEEDED') return replayCandidate(this.#requiredSubmission(existing.submissionId))
    const submission = this.#state.submissions.get(command.submissionId)
    if (!submission) return { kind: 'INVALID_STATE' }
    if (submission.status !== 'draft' && submission.status !== 'uploading') return { kind: 'ALREADY_FINALIZED' }
    return this.#atomic((state) => {
      const target = state.submissions.get(command.submissionId)
      if (!target) integrity()
      if (target.revision !== command.expectedRevision || this.#takeFault('CAS_ZERO_ROW')) return { kind: 'CAS_FAILED' } as const
      const submissionPhotos = [...state.photos.values()].filter((p) => p.submissionId === target.id)
      if (submissionPhotos.some((photo) => photo.status !== 'uploading')) return { kind: 'INVALID_STATE' } as const
      const actual = submissionPhotos.map((p) => p.id).sort()
      if (actual.length !== command.photoIds.length || actual.some((id, index) => id !== command.photoIds[index])) return { kind: 'INVALID_STATE' } as const
      if (target.uploadTokenHash !== command.presentedTokenHash || target.uploadTokenConsumedAt !== null) return { kind: 'INVALID_STATE' } as const
      if (state.audits.has(command.audit.id)) integrity()
      const finalized = { ...target, status: 'pending' as const, finalizedAt: command.finalizedAt,
        uploadTokenConsumedAt: command.finalizedAt, revision: target.revision + 1, lastMutationId: command.mutationId }
      state.submissions.set(target.id, finalized)
      for (const photo of state.photos.values()) if (photo.submissionId === target.id) photo.status = 'pending'
      state.audits.set(command.audit.id, structuredClone(command.audit))
      state.ledgers.set(identityKey(command.identity), { identity: structuredClone(command.identity), status: 'SUCCEEDED', submissionId: target.id, mutationId: command.mutationId, attempts: [] })
      return { kind: 'FINALIZED', submission: structuredClone(finalized) } as const
    })
  }

  async readFinalizeOutcome(identity: BusinessOperationIdentity): Promise<FinalizeReadResult> {
    validateIdentity(identity, 'finalize-submission')
    const ledger = this.#lookup(identity)
    if (!ledger) return { kind: 'NOT_FOUND' }
    if (ledger.identity.requestHash !== identity.requestHash) return { kind: 'INVALID_STATE' }
    return ledger.status === 'SUCCEEDED'
      ? replayCandidate(this.#requiredSubmission(ledger.submissionId))
      : ledger.status === 'QUARANTINED' ? { kind: 'RECOVERY_REQUIRED' } : { kind: 'INVALID_STATE' }
  }

  async claimCleanup(command: ClaimCleanupCommand): Promise<ClaimCleanupResult> {
    validateIdentity(command.identity, 'upload-photo')
    validateLegacyNow(command.now)
    const now = this.#trustedNow()
    validateLease(now, command.leaseExpiresAt)
    if (command.ownerId.length === 0 || command.attemptId.length === 0 || command.exactObjectKey.length === 0) integrity()
    const ledger = this.#lookup(command.identity)
    if (!ledger || ledger.status === 'QUARANTINED') return ledger ? { kind: 'QUARANTINED' } : { kind: 'INVALID_STATE' }
    if ([...this.#state.photos.values()].some((p) => p.originalObjectKey === command.exactObjectKey)) return { kind: 'INVALID_STATE' }
    const attempt = ledger.attempts.find((a) => a.attemptId === command.attemptId && a.exactObjectKey === command.exactObjectKey)
    if (!attempt || !isCleanupEligibleAttempt(ledger, attempt)) return { kind: 'INVALID_STATE' }
    const key = cleanupKey(command.identity, command.attemptId)
    const current = this.#state.cleanup.get(key)
    if (current?.status === 'COMPLETED') return { kind: 'STALE' }
    if (current && Date.parse(now) < Date.parse(current.leaseExpiresAt)) return { kind: 'PENDING', leaseExpiresAt: current.leaseExpiresAt }
    if (current && current.ownerId === command.ownerId) return { kind: 'INVALID_STATE' }
    return this.#atomic((state) => {
      const generation = (state.cleanup.get(key)?.generation ?? 0) + 1
      state.cleanup.set(key, { exactObjectKey: command.exactObjectKey, ownerId: command.ownerId,
        generation, leaseExpiresAt: command.leaseExpiresAt, status: 'CLAIMED', deleteAuthorizedAt: undefined })
      return { kind: 'CLAIMED', generation, ownerId: command.ownerId, exactObjectKey: command.exactObjectKey } as const
    })
  }

  async authorizeCleanupDelete(command: AuthorizeCleanupDeleteCommand): Promise<AuthorizeCleanupDeleteResult> {
    validateIdentity(command.identity, 'upload-photo')
    validateLegacyNow(command.now)
    const now = this.#trustedNow()
    return this.#atomic((state) => {
      const ledger = state.ledgers.get(identityKey(command.identity))
      if (!ledger) return { kind: 'INVALID_STATE' } as const
      if (ledger.status === 'QUARANTINED') return { kind: 'QUARANTINED' } as const
      const attempt = ledger.attempts.find((item) => item.attemptId === command.attemptId && item.exactObjectKey === command.exactObjectKey)
      if (!attempt || !isCleanupEligibleAttempt(ledger, attempt)) return { kind: 'INVALID_STATE' } as const
      if ([...state.photos.values()].some((photo) => photo.originalObjectKey === command.exactObjectKey)) return { kind: 'INVALID_STATE' } as const
      const cleanup = state.cleanup.get(cleanupKey(command.identity, command.attemptId))
      if (!cleanup || cleanup.status !== 'CLAIMED' || cleanup.exactObjectKey !== command.exactObjectKey) return { kind: 'INVALID_STATE' } as const
      if (cleanup.ownerId !== command.cleanupOwnerId || cleanup.generation !== command.cleanupGeneration) return { kind: 'STALE' } as const
      if (Date.parse(now) >= Date.parse(cleanup.leaseExpiresAt)) return { kind: 'EXPIRED' } as const
      cleanup.deleteAuthorizedAt = now
      return { kind: 'AUTHORIZED', exactObjectKey: command.exactObjectKey } as const
    })
  }

  async completeCleanup(command: CompleteCleanupCommand): Promise<CompleteCleanupResult> {
    validateIdentity(command.identity, 'upload-photo')
    if (command.deleteOutcome !== 'DELETED' && command.deleteOutcome !== 'AMBIGUOUS') integrity()
    const now = this.#trustedNow()
    return this.#atomic((state) => {
      const cleanup = state.cleanup.get(cleanupKey(command.identity, command.attemptId))
      if (!cleanup || cleanup.exactObjectKey !== command.exactObjectKey) return { kind: 'INVALID_STATE' } as const
      if (cleanup.ownerId !== command.ownerId || cleanup.generation !== command.generation || this.#takeFault('STALE_OWNER')) return { kind: 'STALE' } as const
      if (cleanup.status === 'COMPLETED') return { kind: 'REPLAY' } as const
      if (Date.parse(now) >= Date.parse(cleanup.leaseExpiresAt)) return { kind: 'EXPIRED' } as const
      const ledger = state.ledgers.get(identityKey(command.identity))
      const attempt = ledger?.attempts.find((item) => item.attemptId === command.attemptId && item.exactObjectKey === command.exactObjectKey)
      if (!ledger || !attempt) return { kind: 'INVALID_STATE' } as const
      if (ledger.status === 'QUARANTINED' || attempt.status === 'QUARANTINED') return { kind: 'QUARANTINED' } as const
      if (!isCleanupEligibleAttempt(ledger, attempt)
        || [...state.photos.values()].some((photo) => photo.originalObjectKey === command.exactObjectKey)
        || cleanup.deleteAuthorizedAt === undefined) return { kind: 'INVALID_STATE' } as const
      if (command.deleteOutcome === 'AMBIGUOUS') {
        cleanup.deleteAuthorizedAt = undefined
        attempt.status = 'QUARANTINED'
        ledger.status = 'QUARANTINED'
        return { kind: 'RECOVERY_REQUIRED' } as const
      }
      cleanup.status = 'COMPLETED'
      return { kind: 'COMPLETED' } as const
    })
  }

  #lookup(identity: BusinessOperationIdentity): Ledger | undefined { return this.#state.ledgers.get(identityKey(identity)) }
  #createExisting(ledger: Ledger, identity: BusinessOperationIdentity, now: string): CreateDraftResult {
    if (ledger.identity.requestHash !== identity.requestHash) return { kind: 'CONFLICT' }
    if (ledger.status === 'SUCCEEDED' && ledger.createReplay) {
      if (Date.parse(now) >= Date.parse(ledger.createReplay.ledgerExpiresAt)) return { kind: 'EXPIRED' }
      return { kind: 'REPLAY', replay: structuredClone(ledger.createReplay) }
    }
    if (ledger.status === 'QUARANTINED') return { kind: 'RECOVERY_REQUIRED' }
    return { kind: 'INVALID_STATE' }
  }
  #requiredPhoto(id?: string): StoredGalleryPhoto { const value = id && this.#state.photos.get(id); if (!value) integrity(); return structuredClone(value) }
  #requiredSubmission(id?: string): StoredGallerySubmission { const value = id && this.#state.submissions.get(id); if (!value) integrity(); return structuredClone(value) }
  #takeFault(value: InMemoryBusinessFault): boolean { if (this.#fault !== value) return false; this.#fault = null; return true }
  #trustedNow(): string {
    const value = this.#clock.now()
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) integrity()
    const observed = value.getTime()
    this.#maximumObservedTime = Math.max(this.#maximumObservedTime, observed)
    return new Date(this.#maximumObservedTime).toISOString()
  }
  // Deliberately synchronous: allowing an awaited mutation would permit two clones of the same state to overwrite each other.
  #atomic<T>(mutation: (draft: State) => T): T {
    if (this.#takeFault('BEFORE_COMMIT')) throw new GalleryBusinessIdempotencyRepositoryError('DEFINITELY_NOT_COMMITTED')
    const draft = structuredClone(this.#state)
    const result = mutation(draft)
    if (isPromiseLike(result)) integrity()
    this.#state = draft
    if (this.#takeFault('COMMIT_THEN_THROW')) throw new GalleryBusinessIdempotencyRepositoryError('AMBIGUOUS_COMMIT')
    return result
  }
}

function validateIdentity(identity: BusinessOperationIdentity, operation: BusinessOperationIdentity['operation']): void {
  if (identity.operation !== operation || !/^[a-f0-9]{64}$/.test(identity.idempotencyKeyDigest) ||
      !/^[a-f0-9]{64}$/.test(identity.requestHash) ||
      (operation === 'create-draft'
        ? identity.scopeId !== 'fan-create-v1'
        : !/^submission:submission_[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(identity.scopeId))) integrity()
}

function validateSubmissionScope(identity: BusinessOperationIdentity, submissionId: string): void {
  if (identity.scopeId !== `submission:${submissionId}`) integrity()
}

function validateTimestamp(value: string): void {
  const milliseconds = Date.parse(value)
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== value) integrity()
}

function validateLegacyNow(value: string | undefined): void {
  if (value !== undefined) validateTimestamp(value)
}

function validateTokenKeyVersion(value: string): void {
  if (!/^[A-Za-z0-9_.:-]{1,32}$/u.test(value)) integrity()
}

function validateMutationId(value: string): void {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/u.test(value)) integrity()
}

function validateLease(now: string, leaseExpiresAt: string): void {
  validateTimestamp(now)
  validateTimestamp(leaseExpiresAt)
  if (Date.parse(leaseExpiresAt) <= Date.parse(now)) integrity()
}

function validatePhotoId(value: string): void { if (!isCanonicalPhotoId(value)) integrity() }
function isCanonicalPhotoId(value: string): boolean { return /^photo_[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value) }

function identityKey(identity: BusinessOperationIdentity): string {
  return [identity.operation, identity.scopeId, identity.idempotencyKeyDigest].map((value) => `${new TextEncoder().encode(value).byteLength}:${value}`).join('|')
}
function cleanupKey(identity: BusinessOperationIdentity, attemptId: string): string { return `${identityKey(identity)}|${attemptId.length}:${attemptId}` }
function publicLease(attempt: UploadAttempt): UploadAttemptLease { const { attemptId, generation, ownerId, leaseExpiresAt, exactObjectKey } = attempt; return { attemptId, generation, ownerId, leaseExpiresAt, exactObjectKey } }
function isCleanupEligibleAttempt(ledger: Ledger, attempt: UploadAttempt): boolean {
  return attempt.status !== 'WINNER' && (attempt.putOutcome === 'FAILED' || (attempt.putOutcome === 'STORED' && ledger.attempts.at(-1) !== attempt))
}
function isSortedUnique(values: readonly string[]): boolean {
  return values.length > 0 && values.every((value, index) => {
    const previous = values[index - 1]
    return value.length > 0 && (index === 0 || (previous !== undefined && previous < value))
  })
}
function replayCandidate(submission: StoredGallerySubmission): Extract<FinalizeSubmissionResult, { kind: 'REPLAY_CANDIDATE' }> {
  return { kind: 'REPLAY_CANDIDATE', submission, authorizationRequired: 'UPLOAD_TOKEN_REPLAY_ONLY' }
}
function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && 'then' in value && typeof value.then === 'function'
}
function integrity(): never { throw new GalleryBusinessIdempotencyRepositoryError('DATA_INTEGRITY_FAILURE') }
