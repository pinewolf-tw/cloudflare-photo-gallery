import assert from 'node:assert/strict'
import test from 'node:test'

import { GalleryBusinessIdempotencyRepositoryError } from '../src/gallery/businessIdempotencyRepository.ts'
import { InMemoryBusinessIdempotencyRepository } from './gallery-support/inMemoryBusinessIdempotencyRepository.ts'

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const DIGEST = 'c'.repeat(64)
const SUBMISSION = 'submission_123e4567-e89b-42d3-a456-426614174000'
const PHOTO = 'photo_123e4567-e89b-42d3-a456-426614174000'
const DEFAULT_NOW = '2026-10-23T00:00:00.000Z'

class TestClock {
  constructor(value = DEFAULT_NOW) { this.value = value }
  now() { return new Date(this.value) }
  set(value) { this.value = value }
}

class SequenceClock {
  constructor(values) { this.values = [...values]; this.calls = 0 }
  now() {
    const value = this.values[Math.min(this.calls, this.values.length - 1)]
    this.calls += 1
    return new Date(value)
  }
}

const clocks = new WeakMap()
const repositoryAt = (value = DEFAULT_NOW) => {
  const clock = new TestClock(value)
  const repository = new InMemoryBusinessIdempotencyRepository(clock)
  clocks.set(repository, clock)
  return repository
}
const setNow = (repository, value) => clocks.get(repository).set(value)

const identity = (operation, requestHash = HASH_A) => ({
  operation,
  scopeId: operation === 'create-draft' ? 'fan-create-v1' : `submission:${SUBMISSION}`,
  idempotencyKeyDigest: DIGEST,
  requestHash,
})

const submission = (overrides = {}) => ({
  id: SUBMISSION, source: 'fan', status: 'draft', uploaderNickname: 'fan',
  uploadTokenExpiresAt: '2026-10-24T00:00:00.000Z', draftExpiresAt: '2026-10-25T00:00:00.000Z',
  photoCount: 0, totalBytes: 0, createdAt: '2026-10-23T00:00:00.000Z', finalizedAt: null,
  expectedPhotoCount: 1, uploadTokenHash: 'd'.repeat(64), uploadTokenConsumedAt: null,
  revision: 0, lastMutationId: null, ...overrides,
})

const photo = (key, overrides = {}) => ({
  id: PHOTO, submissionId: SUBMISSION, source: 'fan', sortOrder: 0, status: 'uploading',
  metadata: { takenDate: '2026-10-20', photographerName: 'Tester', stadium: null, description: null },
  pendingPhotographerName: null, originalObjectKey: key, originalSha256: 'e'.repeat(64),
  originalMimeType: 'image/jpeg', originalBytes: 123, originalOrientation: 1,
  activeDisplayObjectKey: null, activeThumbnailObjectKey: null, activeVersion: 0,
  processingVersion: null, processingAttemptId: null, processingStartedAt: null,
  reviewerId: null, reviewedAt: null, publishedAt: null, rejectedAt: null, purgeAfter: null,
  hiddenAt: null, deletingAt: null, deletedAt: null, createdAt: '2026-10-23T00:01:00.000Z',
  updatedAt: '2026-10-23T00:01:00.000Z', width: 800, height: 600, revision: 0,
  uploadIdempotencyKey: 'legacy-test-only', processingErrorCode: null, lastMutationId: null, ...overrides,
})

const audit = (id, action, overrides = {}) => ({
  id, action, actorType: 'fan', actorId: null, submissionId: SUBMISSION,
  photoId: null, requestId: 'request_1234567890123456', idempotencyKey: null,
  details: {}, createdAt: '2026-10-23T00:00:00.000Z', ...overrides,
})

const createCommand = (requestHash = HASH_A) => ({
  identity: identity('create-draft', requestHash), submission: submission(),
  audit: audit('audit_create', 'submission.created'), tokenKeyVersion: 'v1',
  tokenExpiresAt: '2026-10-24T00:00:00.000Z', ledgerExpiresAt: '2026-11-23T00:00:00.000Z',
})

async function claimedUpload(repository, { key = 'originals/attempt-1', now = '2026-10-23T00:00:00.000Z', owner = 'worker-a', attempt = 'attempt-1' } = {}) {
  setNow(repository, now)
  return repository.claimUploadAttempt({
    identity: identity('upload-photo'), submissionId: SUBMISSION, attemptId: attempt, ownerId: owner,
    now, leaseExpiresAt: new Date(Date.parse(now) + 60_000).toISOString(), exactObjectKey: key,
  })
}

test('create is atomic, replays same request, and conflicts on a different hash', async () => {
  const repository = repositoryAt()
  const created = await repository.commitCreateDraft(createCommand())
  assert.equal(created.kind, 'CREATED')
  assert.equal((await repository.commitCreateDraft(createCommand())).kind, 'REPLAY')
  assert.equal((await repository.commitCreateDraft(createCommand(HASH_B))).kind, 'CONFLICT')
  assert.equal(repository.snapshot().submissions.size, 1)
  assert.equal(repository.snapshot().audits.size, 1)
})

test('create accepts only the IDEM-1 token key version format', async () => {
  const valid = repositoryAt()
  assert.equal((await valid.commitCreateDraft({ ...createCommand(), tokenKeyVersion: 'preview.v1:key-1' })).kind, 'CREATED')
  for (const tokenKeyVersion of ['', 'bad version', 'x'.repeat(33)]) {
    const repository = repositoryAt()
    await assert.rejects(
      repository.commitCreateDraft({ ...createCommand(), tokenKeyVersion }),
      (error) => error instanceof GalleryBusinessIdempotencyRepositoryError && error.kind === 'DATA_INTEGRITY_FAILURE',
    )
    assert.equal(repository.snapshot().ledgers.size, 0)
  }
})

test('create replay expiry uses the trusted clock at the exact boundary', async () => {
  const repository = repositoryAt()
  await repository.commitCreateDraft(createCommand())
  setNow(repository, '2026-11-22T23:59:59.999Z')
  assert.equal((await repository.readCreateDraftOutcome(identity('create-draft'))).kind, 'REPLAY')
  setNow(repository, '2026-11-23T00:00:00.000Z')
  assert.equal((await repository.readCreateDraftOutcome(identity('create-draft'))).kind, 'EXPIRED')
})

test('one create replay operation uses one trusted-clock snapshot', async () => {
  const clock = new SequenceClock([
    DEFAULT_NOW,
    '2026-10-23T00:00:01.000Z',
    '2026-11-23T00:00:00.000Z',
  ])
  const repository = new InMemoryBusinessIdempotencyRepository(clock)
  assert.equal((await repository.commitCreateDraft(createCommand())).kind, 'CREATED')
  assert.equal((await repository.commitCreateDraft(createCommand())).kind, 'REPLAY')
  assert.equal(clock.calls, 2)
})

test('invalid trusted clock fails closed without committing partial state', async () => {
  const repository = new InMemoryBusinessIdempotencyRepository({ now: () => new Date(Number.NaN) })
  await assert.rejects(
    repository.commitCreateDraft(createCommand()),
    (error) => error.kind === 'DATA_INTEGRITY_FAILURE',
  )
  assert.equal(repository.snapshot().ledgers.size, 0)
  assert.equal(repository.snapshot().submissions.size, 0)
  assert.equal(repository.snapshot().audits.size, 0)
})

test('length-framed canonical identity rejects invalid scope and avoids ambiguous components', async () => {
  const repository = repositoryAt()
  await assert.rejects(
    repository.commitCreateDraft({ ...createCommand(), identity: { ...identity('create-draft'), scopeId: 'fan-create-v1|64:evil' } }),
    (error) => error instanceof GalleryBusinessIdempotencyRepositoryError && error.kind === 'DATA_INTEGRITY_FAILURE',
  )
})

test('BEFORE_COMMIT rolls back and COMMIT_THEN_THROW supports read-after-error', async () => {
  const before = repositoryAt()
  before.injectFault('BEFORE_COMMIT')
  await assert.rejects(before.commitCreateDraft(createCommand()), (error) => error.kind === 'DEFINITELY_NOT_COMMITTED')
  assert.equal(before.snapshot().ledgers.size, 0)
  assert.equal(before.snapshot().submissions.size, 0)

  const ambiguous = repositoryAt()
  ambiguous.injectFault('COMMIT_THEN_THROW')
  await assert.rejects(ambiguous.commitCreateDraft(createCommand()), (error) => error.kind === 'AMBIGUOUS_COMMIT')
  assert.equal((await ambiguous.readCreateDraftOutcome(identity('create-draft'))).kind, 'REPLAY')
})

test('upload claim ambiguous commit is recoverable and takeover increments generation with a new key', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  repository.injectFault('COMMIT_THEN_THROW')
  await assert.rejects(claimedUpload(repository), (error) => error.kind === 'AMBIGUOUS_COMMIT')
  const recovered = await repository.readUploadOutcome(identity('upload-photo'))
  assert.equal(recovered.kind, 'PENDING')
  assert.equal(recovered.lease.generation, 1)

  repository.injectFault('LEASE_EXPIRED')
  const takeover = await claimedUpload(repository, { key: 'originals/attempt-2', owner: 'worker-b', attempt: 'attempt-2' })
  assert.equal(takeover.kind, 'CLAIMED')
  assert.equal(takeover.lease.generation, 2)
  assert.notEqual(takeover.lease.exactObjectKey, recovered.lease.exactObjectKey)
})

test('same upload key with a different request hash conflicts instead of replaying pending state', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  await claimedUpload(repository)
  const result = await repository.claimUploadAttempt({
    identity: identity('upload-photo', HASH_B), submissionId: SUBMISSION, attemptId: 'attempt-other',
    ownerId: 'worker-b', now: '2026-10-23T00:00:00.000Z', leaseExpiresAt: '2026-10-23T00:01:00.000Z',
    exactObjectKey: 'originals/other',
  })
  assert.equal(result.kind, 'CONFLICT')
})

test('late generation-one R2 completion cannot become winner after generation-two takeover', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  const first = await claimedUpload(repository)
  repository.injectFault('LEASE_EXPIRED')
  const second = await claimedUpload(repository, { key: 'originals/attempt-2', owner: 'worker-b', attempt: 'attempt-2' })
  assert.equal(first.kind, 'CLAIMED'); assert.equal(second.kind, 'CLAIMED')
  assert.equal((await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'STORED' })).kind, 'RECORDED')
  assert.equal((await repository.commitUploadedPhoto({
    identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1,
    expectedSubmissionRevision: 0, photo: photo('originals/attempt-1'), audit: audit('audit_old', 'photo.uploaded', { photoId: PHOTO }),
  })).kind, 'STALE')
  assert.equal(repository.snapshot().photos.size, 0)
})

test('current upload winner commits atomically, replays, and audits exactly once', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  await claimedUpload(repository)
  await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'STORED' })
  const command = {
    identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1,
    expectedSubmissionRevision: 0, photo: photo('originals/attempt-1'), audit: audit('audit_upload', 'photo.uploaded', { photoId: PHOTO }),
  }
  assert.equal((await repository.commitUploadedPhoto(command)).kind, 'CREATED')
  assert.equal((await repository.commitUploadedPhoto(command)).kind, 'REPLAY')
  assert.equal(repository.snapshot().audits.size, 1)
  assert.equal(repository.snapshot().submissions.get(SUBMISSION).revision, 1)
})

test('upload CAS zero-row leaves photo, audit, and ledger uncommitted', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  await claimedUpload(repository)
  await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'STORED' })
  repository.injectFault('CAS_ZERO_ROW')
  const result = await repository.commitUploadedPhoto({
    identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1,
    expectedSubmissionRevision: 0, photo: photo('originals/attempt-1'), audit: audit('audit_upload', 'photo.uploaded', { photoId: PHOTO }),
  })
  assert.equal(result.kind, 'CAS_FAILED')
  assert.equal(repository.snapshot().photos.size, 0)
  assert.equal(repository.snapshot().audits.size, 0)
})

test('quarantined upload cannot replay, win, or enter cleanup', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  await claimedUpload(repository)
  assert.equal((await repository.quarantineUploadAttempt({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1 })).kind, 'QUARANTINED')
  assert.equal((await repository.readUploadOutcome(identity('upload-photo'))).kind, 'QUARANTINED')
  assert.equal((await repository.claimCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-a', now: '2026-10-23T00:02:00.000Z', leaseExpiresAt: '2026-10-23T00:03:00.000Z' })).kind, 'QUARANTINED')
})

test('finalize enforces exact sorted photo set, revision CAS, token, and exactly-once audit', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission({ photoCount: 1, totalBytes: 123 }))
  repository.seedPhoto(photo('originals/attempt-1'))
  const command = {
    identity: identity('finalize-submission'), submissionId: SUBMISSION, expectedRevision: 0,
    photoIds: [PHOTO], presentedTokenHash: 'd'.repeat(64), mutationId: 'mutation-finalize',
    audit: audit('audit_finalize', 'submission.finalized'), finalizedAt: '2026-10-23T00:05:00.000Z',
  }
  assert.equal((await repository.finalizeSubmission({ ...command, photoIds: [] })).kind, 'INVALID_STATE')
  assert.equal((await repository.finalizeSubmission({ ...command, photoIds: [PHOTO, PHOTO] })).kind, 'INVALID_STATE')
  assert.equal((await repository.finalizeSubmission(command)).kind, 'FINALIZED')
  assert.equal((await repository.finalizeSubmission(command)).kind, 'REPLAY_CANDIDATE')
  const state = repository.snapshot()
  assert.equal(state.audits.size, 1)
  assert.equal(state.photos.get(PHOTO).status, 'pending')
  assert.equal(state.submissions.get(SUBMISSION).uploadTokenConsumedAt, command.finalizedAt)
})

test('different finalize key after success is ALREADY_FINALIZED and CAS zero-row has no side effects', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission({ photoCount: 1, totalBytes: 123 }))
  repository.seedPhoto(photo('originals/attempt-1'))
  const base = {
    identity: identity('finalize-submission'), submissionId: SUBMISSION, expectedRevision: 0, photoIds: [PHOTO],
    presentedTokenHash: 'd'.repeat(64), mutationId: 'mutation-finalize',
    audit: audit('audit_finalize', 'submission.finalized'), finalizedAt: '2026-10-23T00:05:00.000Z',
  }
  repository.injectFault('CAS_ZERO_ROW')
  assert.equal((await repository.finalizeSubmission(base)).kind, 'CAS_FAILED')
  assert.equal(repository.snapshot().audits.size, 0)
  assert.equal(repository.snapshot().ledgers.size, 0)
  assert.equal((await repository.finalizeSubmission(base)).kind, 'FINALIZED')
  const otherIdentity = { ...identity('finalize-submission'), idempotencyKeyDigest: 'f'.repeat(64) }
  assert.equal((await repository.finalizeSubmission({ ...base, identity: otherIdentity, audit: audit('audit_other', 'submission.finalized') })).kind, 'ALREADY_FINALIZED')
})

test('finalize commit-then-throw is recovered by reading the successful ledger', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission({ photoCount: 1, totalBytes: 123 }))
  repository.seedPhoto(photo('originals/attempt-1'))
  const command = {
    identity: identity('finalize-submission'), submissionId: SUBMISSION, expectedRevision: 0, photoIds: [PHOTO],
    presentedTokenHash: 'd'.repeat(64), mutationId: 'mutation-finalize',
    audit: audit('audit_finalize', 'submission.finalized'), finalizedAt: '2026-10-23T00:05:00.000Z',
  }
  repository.injectFault('COMMIT_THEN_THROW')
  await assert.rejects(repository.finalizeSubmission(command), (error) => error.kind === 'AMBIGUOUS_COMMIT')
  const recovered = await repository.readFinalizeOutcome(identity('finalize-submission'))
  assert.equal(recovered.kind, 'REPLAY_CANDIDATE')
  assert.equal(repository.snapshot().audits.size, 1)
})

test('cleanup uses exact key, owner and generation CAS; stale cleaner cannot complete', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  await claimedUpload(repository)
  await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'FAILED' })
  setNow(repository, '2026-10-23T00:02:00.000Z')
  const first = await repository.claimCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-a', now: '2020-01-01T00:00:00.000Z', leaseExpiresAt: '2026-10-23T00:03:00.000Z' })
  assert.equal(first.kind, 'CLAIMED')
  setNow(repository, '2026-10-23T00:04:00.000Z')
  const takeover = await repository.claimCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-b', now: '2026-10-23T00:04:00.000Z', leaseExpiresAt: '2026-10-23T00:05:00.000Z' })
  assert.equal(takeover.kind, 'CLAIMED'); assert.equal(takeover.generation, 2)
  assert.equal((await repository.completeCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-a', generation: 1, deleteOutcome: 'DELETED' })).kind, 'STALE')
  assert.equal((await repository.authorizeCleanupDelete({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', cleanupOwnerId: 'cleaner-b', cleanupGeneration: 2 })).kind, 'AUTHORIZED')
  assert.equal((await repository.completeCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-b', generation: 2, deleteOutcome: 'DELETED' })).kind, 'COMPLETED')
})

test('cleanup is rejected when an exact object key is referenced by a photo', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  await claimedUpload(repository)
  await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'FAILED' })
  repository.seedPhoto(photo('originals/attempt-1'))
  const result = await repository.claimCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-a', now: '2026-10-23T00:02:00.000Z', leaseExpiresAt: '2026-10-23T00:03:00.000Z' })
  assert.equal(result.kind, 'INVALID_STATE')
})

test('finalize success only returns an authorization-required replay candidate', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission({ photoCount: 1, totalBytes: 123 }))
  repository.seedPhoto(photo('originals/attempt-1'))
  const command = {
    identity: identity('finalize-submission'), submissionId: SUBMISSION, expectedRevision: 0, photoIds: [PHOTO],
    presentedTokenHash: 'd'.repeat(64), mutationId: 'mutation-finalize',
    audit: audit('audit_finalize', 'submission.finalized'), finalizedAt: '2026-10-23T00:05:00.000Z',
  }
  assert.equal((await repository.finalizeSubmission(command)).kind, 'FINALIZED')
  const correct = await repository.finalizeSubmission(command)
  const wrong = await repository.finalizeSubmission({ ...command, presentedTokenHash: '0'.repeat(64) })
  assert.deepEqual([correct.kind, wrong.kind], ['REPLAY_CANDIDATE', 'REPLAY_CANDIDATE'])
  assert.equal(correct.authorizationRequired, 'UPLOAD_TOKEN_REPLAY_ONLY')
  assert.equal(repository.snapshot().audits.size, 1)
  assert.equal(repository.snapshot().submissions.get(SUBMISSION).revision, 1)
  assert.equal([...repository.snapshot().ledgers.values()][0].mutationId, 'mutation-finalize')
  assert.equal((await repository.finalizeSubmission({ ...command, identity: identity('finalize-submission', HASH_B) })).kind, 'CONFLICT')
})

test('finalize mutation identity is explicit, validated, and never creates a pending ledger', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission({ photoCount: 1, totalBytes: 123 }))
  repository.seedPhoto(photo('originals/attempt-1'))
  const command = {
    identity: identity('finalize-submission'), submissionId: SUBMISSION, expectedRevision: 0, photoIds: [PHOTO],
    presentedTokenHash: 'd'.repeat(64), mutationId: 'mutation.finalize:v1',
    audit: audit('audit_finalize', 'submission.finalized'), finalizedAt: '2026-10-23T00:05:00.000Z',
  }
  await assert.rejects(
    repository.finalizeSubmission({ ...command, mutationId: 'invalid mutation id' }),
    (error) => error.kind === 'DATA_INTEGRITY_FAILURE',
  )
  assert.equal(repository.snapshot().ledgers.size, 0)
  assert.equal((await repository.finalizeSubmission(command)).kind, 'FINALIZED')
  const ledger = [...repository.snapshot().ledgers.values()][0]
  assert.equal(ledger.status, 'SUCCEEDED')
  assert.equal(ledger.mutationId, command.mutationId)
})

test('finalize compares every submission photo and rejects illegal or omitted states', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission({ photoCount: 2, totalBytes: 246 }))
  repository.seedPhoto(photo('originals/attempt-1'))
  const otherPhoto = 'photo_123e4567-e89b-42d3-a456-426614174001'
  repository.seedPhoto(photo('originals/attempt-2', { id: otherPhoto, status: 'pending' }))
  const command = {
    identity: identity('finalize-submission'), submissionId: SUBMISSION, expectedRevision: 0,
    photoIds: [PHOTO, otherPhoto].sort(), presentedTokenHash: 'd'.repeat(64), mutationId: 'mutation-finalize',
    audit: audit('audit_finalize', 'submission.finalized'), finalizedAt: '2026-10-23T00:05:00.000Z',
  }
  assert.equal((await repository.finalizeSubmission(command)).kind, 'INVALID_STATE')
  assert.equal(repository.snapshot().audits.size, 0)
})

test('upload takeover requires expiry, a new owner, and keys unique across all generations', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  await claimedUpload(repository)
  const sameOwner = await claimedUpload(repository, { key: 'originals/attempt-2', now: '2026-10-23T00:01:00.000Z', owner: 'worker-a', attempt: 'attempt-2' })
  assert.equal(sameOwner.kind, 'INVALID_STATE')
  const second = await claimedUpload(repository, { key: 'originals/attempt-2', now: '2026-10-23T00:01:00.000Z', owner: 'worker-b', attempt: 'attempt-2' })
  assert.equal(second.kind, 'CLAIMED'); assert.equal(second.lease.generation, 2)
  const reused = await claimedUpload(repository, { key: 'originals/attempt-1', now: '2026-10-23T00:02:00.000Z', owner: 'worker-c', attempt: 'attempt-3' })
  assert.equal(reused.kind, 'INVALID_STATE')
})

test('upload claim rejects cross-submission identities and invalid lease timestamps', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  const otherSubmission = 'submission_123e4567-e89b-42d3-a456-426614174001'
  await assert.rejects(repository.claimUploadAttempt({
    identity: identity('upload-photo'), submissionId: otherSubmission, attemptId: 'attempt-x', ownerId: 'worker-x',
    now: '2026-10-23T00:00:00.000Z', leaseExpiresAt: '2026-10-23T00:01:00.000Z', exactObjectKey: 'originals/x',
  }), (error) => error.kind === 'DATA_INTEGRITY_FAILURE')
  await assert.rejects(repository.claimUploadAttempt({
    identity: identity('upload-photo'), submissionId: SUBMISSION, attemptId: 'attempt-x', ownerId: 'worker-x',
    now: 'not-a-date', leaseExpiresAt: '2026-10-23T00:01:00.000Z', exactObjectKey: 'originals/x',
  }), (error) => error.kind === 'DATA_INTEGRITY_FAILURE')
  setNow(repository, '2026-10-23T00:01:00.000Z')
  await assert.rejects(repository.claimUploadAttempt({
    identity: identity('upload-photo'), submissionId: SUBMISSION, attemptId: 'attempt-x', ownerId: 'worker-x',
    now: '2020-01-01T00:00:00.000Z', leaseExpiresAt: '2026-10-23T00:01:00.000Z', exactObjectKey: 'originals/x',
  }), (error) => error.kind === 'DATA_INTEGRITY_FAILURE')
})

test('upload commit rejects cross-submission photo and audit identity', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  await claimedUpload(repository)
  await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'STORED' })
  const otherSubmission = 'submission_123e4567-e89b-42d3-a456-426614174001'
  await assert.rejects(repository.commitUploadedPhoto({
    identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1,
    expectedSubmissionRevision: 0, photo: photo('originals/attempt-1', { submissionId: otherSubmission }),
    audit: audit('audit_bad', 'photo.uploaded', { photoId: PHOTO, submissionId: otherSubmission }),
  }), (error) => error.kind === 'DATA_INTEGRITY_FAILURE')
})

test('persistent QUARANTINED and STALE_OWNER faults exercise their intended branches', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  await claimedUpload(repository)
  await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'STORED' })
  repository.injectFault('STALE_OWNER')
  assert.equal((await repository.commitUploadedPhoto({
    identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1,
    expectedSubmissionRevision: 0, photo: photo('originals/attempt-1'), audit: audit('audit_upload', 'photo.uploaded', { photoId: PHOTO }),
  })).kind, 'STALE')
  repository.injectFault('QUARANTINED')
  assert.equal((await repository.commitUploadedPhoto({
    identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1,
    expectedSubmissionRevision: 0, photo: photo('originals/attempt-1'), audit: audit('audit_upload', 'photo.uploaded', { photoId: PHOTO }),
  })).kind, 'QUARANTINED')
  assert.equal((await repository.readUploadOutcome(identity('upload-photo'))).kind, 'QUARANTINED')
})

test('cleanup delete authorization is current, leased, eligible, and non-transactional', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  await claimedUpload(repository)
  await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'FAILED' })
  setNow(repository, '2026-10-23T00:02:00.000Z')
  const first = await repository.claimCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-a', now: '2020-01-01T00:00:00.000Z', leaseExpiresAt: '2026-10-23T00:03:00.000Z' })
  assert.equal(first.kind, 'CLAIMED')
  setNow(repository, '2026-10-23T00:02:30.000Z')
  assert.equal((await repository.authorizeCleanupDelete({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', cleanupOwnerId: 'cleaner-a', cleanupGeneration: 1, now: '2026-10-23T00:02:30.000Z' })).kind, 'AUTHORIZED')
  repository.seedPhoto(photo('originals/unrelated'))
  await assert.rejects(Promise.resolve().then(() => repository.seedPhoto(photo('originals/attempt-1'))), (error) => error.kind === 'DATA_INTEGRITY_FAILURE')
  setNow(repository, '2026-10-23T00:03:00.000Z')
  assert.equal((await repository.authorizeCleanupDelete({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', cleanupOwnerId: 'cleaner-a', cleanupGeneration: 1, now: '2020-01-01T00:00:00.000Z' })).kind, 'EXPIRED')
  const second = await repository.claimCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-b', now: '2026-10-23T00:03:00.000Z', leaseExpiresAt: '2026-10-23T00:04:00.000Z' })
  assert.equal(second.kind, 'CLAIMED')
  setNow(repository, '2026-10-23T00:03:30.000Z')
  assert.equal((await repository.authorizeCleanupDelete({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', cleanupOwnerId: 'cleaner-a', cleanupGeneration: 1, now: '2026-10-23T00:03:30.000Z' })).kind, 'STALE')
  await repository.quarantineUploadAttempt({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1 })
  assert.equal((await repository.authorizeCleanupDelete({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', cleanupOwnerId: 'cleaner-b', cleanupGeneration: 2, now: '2026-10-23T00:03:30.000Z' })).kind, 'QUARANTINED')
})

test('cleanup completion uses the trusted clock and quarantines an ambiguous delete', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  await claimedUpload(repository)
  await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'FAILED' })
  setNow(repository, '2026-10-23T00:02:00.000Z')
  await repository.claimCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-a', leaseExpiresAt: '2026-10-23T00:03:00.000Z' })
  await repository.authorizeCleanupDelete({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', cleanupOwnerId: 'cleaner-a', cleanupGeneration: 1 })
  assert.equal((await repository.completeCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-a', generation: 1, deleteOutcome: 'AMBIGUOUS' })).kind, 'RECOVERY_REQUIRED')
  assert.equal((await repository.readUploadOutcome(identity('upload-photo'))).kind, 'QUARANTINED')
  assert.equal(repository.snapshot().cleanup.values().next().value.deleteAuthorizedAt, undefined)

  const expired = repositoryAt()
  expired.seedSubmission(submission())
  await claimedUpload(expired)
  await expired.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'FAILED' })
  setNow(expired, '2026-10-23T00:02:00.000Z')
  await expired.claimCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-a', leaseExpiresAt: '2026-10-23T00:03:00.000Z' })
  await expired.authorizeCleanupDelete({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', cleanupOwnerId: 'cleaner-a', cleanupGeneration: 1 })
  setNow(expired, '2026-10-23T00:03:00.000Z')
  assert.equal((await expired.completeCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-a', generation: 1, deleteOutcome: 'DELETED' })).kind, 'EXPIRED')
  assert.equal(expired.snapshot().cleanup.values().next().value.status, 'CLAIMED')
})

test('expired cleanup lease stays expired after the trusted clock rolls back', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  await claimedUpload(repository)
  await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'FAILED' })
  setNow(repository, '2026-10-23T00:02:00.000Z')
  await repository.claimCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-a', leaseExpiresAt: '2026-10-23T00:03:00.000Z' })
  setNow(repository, '2026-10-23T00:03:00.000Z')
  assert.equal((await repository.authorizeCleanupDelete({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', cleanupOwnerId: 'cleaner-a', cleanupGeneration: 1 })).kind, 'EXPIRED')
  setNow(repository, '2026-10-23T00:02:30.000Z')
  assert.equal((await repository.authorizeCleanupDelete({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', cleanupOwnerId: 'cleaner-a', cleanupGeneration: 1 })).kind, 'EXPIRED')
})

test('cleanup completion requires internal authorization and fences completed replay', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  await claimedUpload(repository)
  await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'FAILED' })
  setNow(repository, '2026-10-23T00:02:00.000Z')
  await repository.claimCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-a', leaseExpiresAt: '2026-10-23T00:03:00.000Z' })
  const completion = { identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-a', generation: 1, deleteOutcome: 'DELETED' }
  assert.equal((await repository.completeCleanup(completion)).kind, 'INVALID_STATE')
  await repository.authorizeCleanupDelete({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', cleanupOwnerId: 'cleaner-a', cleanupGeneration: 1 })
  assert.equal((await repository.completeCleanup(completion)).kind, 'COMPLETED')
  assert.equal((await repository.completeCleanup({ ...completion, ownerId: 'cleaner-b' })).kind, 'STALE')
  assert.equal((await repository.completeCleanup({ ...completion, generation: 0 })).kind, 'STALE')
  assert.equal((await repository.completeCleanup(completion)).kind, 'REPLAY')
})

test('cleanup authorization cannot cross generations and eligibility changes fail closed', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  await claimedUpload(repository)
  await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'FAILED' })
  setNow(repository, '2026-10-23T00:02:00.000Z')
  await repository.claimCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-a', leaseExpiresAt: '2026-10-23T00:03:00.000Z' })
  await repository.authorizeCleanupDelete({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', cleanupOwnerId: 'cleaner-a', cleanupGeneration: 1 })
  assert.equal((await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'STORED' })).kind, 'INVALID_STATE')
  assert.equal(repository.snapshot().cleanup.values().next().value.deleteAuthorizedAt, '2026-10-23T00:02:00.000Z')
  assert.equal((await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'AMBIGUOUS' })).kind, 'QUARANTINED')
  assert.equal(repository.snapshot().cleanup.values().next().value.deleteAuthorizedAt, undefined)
  assert.equal((await repository.completeCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-a', generation: 1, deleteOutcome: 'DELETED' })).kind, 'QUARANTINED')

  const takeover = repositoryAt()
  takeover.seedSubmission(submission())
  await claimedUpload(takeover)
  await takeover.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'FAILED' })
  setNow(takeover, '2026-10-23T00:02:00.000Z')
  await takeover.claimCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-a', leaseExpiresAt: '2026-10-23T00:03:00.000Z' })
  await takeover.authorizeCleanupDelete({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', cleanupOwnerId: 'cleaner-a', cleanupGeneration: 1 })
  setNow(takeover, '2026-10-23T00:03:00.000Z')
  await takeover.claimCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-b', leaseExpiresAt: '2026-10-23T00:04:00.000Z' })
  assert.equal((await takeover.completeCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-b', generation: 2, deleteOutcome: 'DELETED' })).kind, 'INVALID_STATE')
})

test('explicit upload quarantine atomically revokes only its cleanup delete authorization', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())

  await claimedUpload(repository)
  await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'FAILED' })
  setNow(repository, '2026-10-23T00:01:00.000Z')
  await repository.claimCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', ownerId: 'cleaner-a', leaseExpiresAt: '2026-10-23T00:05:00.000Z' })
  await repository.authorizeCleanupDelete({ identity: identity('upload-photo'), attemptId: 'attempt-1', exactObjectKey: 'originals/attempt-1', cleanupOwnerId: 'cleaner-a', cleanupGeneration: 1 })

  assert.equal((await claimedUpload(repository, { key: 'originals/attempt-2', now: '2026-10-23T00:01:00.000Z', owner: 'worker-b', attempt: 'attempt-2' })).kind, 'CLAIMED')
  await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-2', ownerId: 'worker-b', generation: 2, outcome: 'FAILED' })
  await repository.claimCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-2', exactObjectKey: 'originals/attempt-2', ownerId: 'cleaner-b', leaseExpiresAt: '2026-10-23T00:05:00.000Z' })
  await repository.authorizeCleanupDelete({ identity: identity('upload-photo'), attemptId: 'attempt-2', exactObjectKey: 'originals/attempt-2', cleanupOwnerId: 'cleaner-b', cleanupGeneration: 1 })

  const before = [...repository.snapshot().cleanup.values()]
  assert.equal(before.find((item) => item.exactObjectKey === 'originals/attempt-1').deleteAuthorizedAt, '2026-10-23T00:01:00.000Z')
  assert.equal(before.find((item) => item.exactObjectKey === 'originals/attempt-2').deleteAuthorizedAt, '2026-10-23T00:01:00.000Z')

  assert.equal((await repository.quarantineUploadAttempt({ identity: identity('upload-photo'), attemptId: 'attempt-2', ownerId: 'worker-b', generation: 2 })).kind, 'QUARANTINED')
  const snapshot = repository.snapshot()
  const ledger = snapshot.ledgers.values().next().value
  const quarantinedAttempt = ledger.attempts.find((item) => item.attemptId === 'attempt-2')
  const unrelatedCleanup = [...snapshot.cleanup.values()].find((item) => item.exactObjectKey === 'originals/attempt-1')
  const quarantinedCleanup = [...snapshot.cleanup.values()].find((item) => item.exactObjectKey === 'originals/attempt-2')

  assert.equal(ledger.status, 'QUARANTINED')
  assert.equal(quarantinedAttempt.status, 'QUARANTINED')
  assert.equal(quarantinedCleanup.deleteAuthorizedAt, undefined)
  assert.deepEqual(
    { ownerId: quarantinedCleanup.ownerId, generation: quarantinedCleanup.generation, leaseExpiresAt: quarantinedCleanup.leaseExpiresAt },
    { ownerId: 'cleaner-b', generation: 1, leaseExpiresAt: '2026-10-23T00:05:00.000Z' },
  )
  assert.equal(unrelatedCleanup.deleteAuthorizedAt, '2026-10-23T00:01:00.000Z')
  assert.equal((await repository.completeCleanup({ identity: identity('upload-photo'), attemptId: 'attempt-2', exactObjectKey: 'originals/attempt-2', ownerId: 'cleaner-b', generation: 1, deleteOutcome: 'DELETED' })).kind, 'QUARANTINED')
})

test('Promise.all claims and commits remain serialized by the synchronous fake mutation boundary', async () => {
  const repository = repositoryAt()
  repository.seedSubmission(submission())
  const claims = await Promise.all([claimedUpload(repository), claimedUpload(repository, { key: 'originals/attempt-2', owner: 'worker-b', attempt: 'attempt-2' })])
  assert.deepEqual(claims.map((result) => result.kind), ['CLAIMED', 'PENDING'])
  await repository.recordUploadPutOutcome({ identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1, outcome: 'STORED' })
  const command = {
    identity: identity('upload-photo'), attemptId: 'attempt-1', ownerId: 'worker-a', generation: 1,
    expectedSubmissionRevision: 0, photo: photo('originals/attempt-1'), audit: audit('audit_upload', 'photo.uploaded', { photoId: PHOTO }),
  }
  const commits = await Promise.all([repository.commitUploadedPhoto(command), repository.commitUploadedPhoto(command)])
  assert.deepEqual(commits.map((result) => result.kind), ['CREATED', 'REPLAY'])
})

test('create read-after-error distinguishes a missing ledger from invalid state', async () => {
  const repository = repositoryAt()
  assert.equal((await repository.readCreateDraftOutcome(identity('create-draft'))).kind, 'NOT_FOUND')
})
