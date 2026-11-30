import assert from 'node:assert/strict'
import test from 'node:test'

import {
  GALLERY_ADMIN_PREVIEW_INITIALIZE_SQL,
  SealedGalleryAdminPreviewInitializeService,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewInitializeService.ts'
import {
  GalleryAdminPreviewMutationCommandFactoryError,
  TrustedGalleryAdminPreviewMutationCommandFactory,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewMutationCommandFactory.ts'
import {
  TrustedGalleryAdminPreviewReconciliationOrchestrator,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewReconciliationOrchestrator.ts'

const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174001'
const CREATED_AT = '2026-10-25T00:00:00.000Z'
const SHA256 = 'a'.repeat(64)

function pendingPreview() {
  return {
    revision: 0,
    preview: {
      photoId: PHOTO_ID,
      photoStatus: 'pending',
      status: 'PENDING',
      version: 1,
      attemptId: null,
      objectKey: null,
      mimeType: null,
      byteLength: null,
      width: null,
      height: null,
      sourceSha256: null,
      claimedSourceSha256: null,
      errorCode: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      completedAt: null,
    },
    history: null,
  }
}

class StateReader {
  constructor() {
    this.photoStatus = 'pending'
    this.current = null
  }

  async getPendingPhotoForPreview() {
    if (this.photoStatus !== 'pending') return { kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' }
    return {
      kind: 'FOUND',
      source: {
        photoId: PHOTO_ID,
        photoStatus: 'pending',
        originalObjectKey: `gallery-original/${PHOTO_ID}/original.webp`,
        originalSha256: SHA256,
        originalMimeType: 'image/webp',
      },
      current: this.current,
    }
  }

  async getCurrentPreviewState() {
    return { kind: 'FOUND', photoStatus: this.photoStatus, current: this.current }
  }

  async getReadyPreviewForAdmin() {
    return { kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' }
  }
}

class FakeRunner {
  constructor(reader, behavior = 'ONE') {
    this.reader = reader
    this.behavior = behavior
    this.prepareCalls = []
    this.dispatchCalls = 0
  }

  prepare(sql, parameters) {
    this.prepareCalls.push({ sql, parameters })
    if (this.behavior === 'PREPARE_THROW') throw new Error('prepare failed')
    return {
      dispatch: async () => {
        this.dispatchCalls += 1
        if (this.behavior === 'DISPATCH_THROW') throw new Error('dispatch failed')
        if (this.behavior === 'COMMIT_THEN_THROW') {
          this.reader.current = pendingPreview()
          throw new Error('response failed after commit')
        }
        if (this.behavior === 'ONE') {
          this.reader.current = pendingPreview()
          return { changes: 1 }
        }
        if (this.behavior === 'ZERO') return { changes: 0 }
        if (this.behavior === 'MISSING') return {}
        if (this.behavior === 'MALFORMED') return { changes: '1' }
        if (this.behavior === 'TWO') return { changes: 2 }
        return this.behavior
      },
    }
  }
}

function createService(options = {}) {
  const reader = options.reader ?? new StateReader()
  const commandFactory = options.commandFactory
    ?? new TrustedGalleryAdminPreviewMutationCommandFactory({
      reader,
      now: () => CREATED_AT,
      createAttemptId: () => 'attempt_123e4567-e89b-42d3-a456-426614174002',
    })
  const statementRunner = options.statementRunner ?? new FakeRunner(reader)
  const reconciliationOrchestrator = options.reconciliationOrchestrator
    ?? new TrustedGalleryAdminPreviewReconciliationOrchestrator(reader)
  return {
    reader,
    statementRunner,
    service: new SealedGalleryAdminPreviewInitializeService({
      commandFactory,
      statementRunner,
      reconciliationOrchestrator,
    }),
  }
}

test('valid initialize dispatches fixed bound SQL once and reconciles committed', async () => {
  const { service, statementRunner } = createService()
  const result = await service.initialize(PHOTO_ID)
  assert.deepEqual(result, {
    dispatchOutcome: 'RESOLVED_ONE_ROW',
    reconciliation: { decision: 'CONFIRMED_COMMITTED', safeRetry: 'FORBIDDEN' },
    mayContinueProcessing: true,
    safeRetry: 'FORBIDDEN',
    cleanupAllowed: false,
  })
  assert.equal(statementRunner.prepareCalls.length, 1)
  assert.equal(statementRunner.dispatchCalls, 1)
  assert.equal(statementRunner.prepareCalls[0].sql, GALLERY_ADMIN_PREVIEW_INITIALIZE_SQL)
  assert.deepEqual(statementRunner.prepareCalls[0].parameters, [
    CREATED_AT, CREATED_AT, PHOTO_ID, PHOTO_ID,
  ])
  assert.equal(GALLERY_ADMIN_PREVIEW_INITIALIZE_SQL.includes(PHOTO_ID), false)
})

test('invalid photo ID fails before factory or driver use', async () => {
  let factoryCalls = 0
  const { service, statementRunner } = createService({
    commandFactory: { createInitialize: async () => { factoryCalls += 1 } },
  })
  const result = await service.initialize('bad')
  assert.equal(result.dispatchOutcome, 'INPUT_INTEGRITY_FAILURE')
  assert.equal(factoryCalls, 0)
  assert.equal(statementRunner.prepareCalls.length, 0)
})

for (const kind of ['NOT_ELIGIBLE', 'DATA_INTEGRITY_FAILURE', 'READ_UNAVAILABLE']) {
  test(`factory ${kind} fails before dispatch`, async () => {
    const commandFactory = {
      createInitialize: async () => {
        throw new GalleryAdminPreviewMutationCommandFactoryError(kind)
      },
    }
    const { service, statementRunner } = createService({ commandFactory })
    const result = await service.initialize(PHOTO_ID)
    assert.equal(result.dispatchOutcome,
      kind === 'DATA_INTEGRITY_FAILURE' ? 'INPUT_INTEGRITY_FAILURE' : 'NOT_DISPATCHED')
    assert.equal(result.reconciliation, null)
    assert.equal(statementRunner.dispatchCalls, 0)
  })
}

test('zero rows reconcile without retry or processing continuation', async () => {
  const reader = new StateReader()
  const statementRunner = new FakeRunner(reader, 'ZERO')
  const { service } = createService({ reader, statementRunner })
  const result = await service.initialize(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ZERO_ROWS')
  assert.equal(result.reconciliation.decision, 'STILL_AMBIGUOUS')
  assert.equal(result.mayContinueProcessing, false)
  assert.equal(result.safeRetry, 'FORBIDDEN')
  assert.equal(statementRunner.dispatchCalls, 1)
})

test('prepare failure is not dispatched and is never reconciled', async () => {
  let reconcileCalls = 0
  const reader = new StateReader()
  const statementRunner = new FakeRunner(reader, 'PREPARE_THROW')
  const { service } = createService({
    reader,
    statementRunner,
    reconciliationOrchestrator: {
      reconcileInitialize: async () => { reconcileCalls += 1 },
    },
  })
  const result = await service.initialize(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'NOT_DISPATCHED')
  assert.equal(statementRunner.dispatchCalls, 0)
  assert.equal(reconcileCalls, 0)
})

test('dispatch exception is unknown and reconciles with the same command', async () => {
  const reader = new StateReader()
  const statementRunner = new FakeRunner(reader, 'DISPATCH_THROW')
  let reconciledCommand
  const actual = new TrustedGalleryAdminPreviewReconciliationOrchestrator(reader)
  const { service } = createService({
    reader,
    statementRunner,
    reconciliationOrchestrator: {
      reconcileInitialize: async (command) => {
        reconciledCommand = command
        return actual.reconcileInitialize(command)
      },
    },
  })
  const result = await service.initialize(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'EXECUTION_EXCEPTION')
  assert.equal(result.reconciliation.decision, 'STILL_AMBIGUOUS')
  assert.equal(reconciledCommand.createdAt, statementRunner.prepareCalls[0].parameters[0])
  assert.equal(statementRunner.dispatchCalls, 1)
})

test('commit then throw is confirmed only by authoritative reconciliation', async () => {
  const reader = new StateReader()
  const statementRunner = new FakeRunner(reader, 'COMMIT_THEN_THROW')
  const { service } = createService({ reader, statementRunner })
  const result = await service.initialize(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'EXECUTION_EXCEPTION')
  assert.equal(result.reconciliation.decision, 'CONFIRMED_COMMITTED')
  assert.equal(result.mayContinueProcessing, true)
  assert.equal(result.safeRetry, 'FORBIDDEN')
  assert.equal(result.cleanupAllowed, false)
})

for (const behavior of ['MISSING', 'MALFORMED', 'TWO']) {
  test(`${behavior} affected-row metadata is unknown and still reconciles`, async () => {
    const reader = new StateReader()
    const statementRunner = new FakeRunner(reader, behavior)
    const { service } = createService({ reader, statementRunner })
    const result = await service.initialize(PHOTO_ID)
    assert.equal(result.dispatchOutcome, 'METADATA_INVALID')
    assert.equal(result.reconciliation.decision, 'STILL_AMBIGUOUS')
    assert.equal(result.mayContinueProcessing, false)
    assert.equal(statementRunner.dispatchCalls, 1)
  })
}

test('reconciliation read unavailable remains ambiguous and fail closed', async () => {
  const reader = new StateReader()
  reader.getCurrentPreviewState = async () => { throw new Error('read unavailable') }
  const statementRunner = new FakeRunner(reader, 'ONE')
  const { service } = createService({ reader, statementRunner })
  const result = await service.initialize(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ONE_ROW')
  assert.equal(result.reconciliation.decision, 'STILL_AMBIGUOUS')
  assert.equal(result.mayContinueProcessing, false)
})

test('reconciliation integrity failure cannot authorize processing', async () => {
  const reader = new StateReader()
  const statementRunner = new FakeRunner(reader, 'ONE')
  const { service } = createService({
    reader,
    statementRunner,
    reconciliationOrchestrator: {
      reconcileInitialize: async () => ({
        decision: 'DATA_INTEGRITY_FAILURE', safeRetry: 'FORBIDDEN',
      }),
    },
  })
  const result = await service.initialize(PHOTO_ID)
  assert.equal(result.reconciliation.decision, 'DATA_INTEGRITY_FAILURE')
  assert.equal(result.mayContinueProcessing, false)
})

test('competing initialize is reconciled without duplicate dispatch', async () => {
  const reader = new StateReader()
  const commandFactory = new TrustedGalleryAdminPreviewMutationCommandFactory({
    reader,
    now: () => CREATED_AT,
    createAttemptId: () => 'attempt_123e4567-e89b-42d3-a456-426614174002',
  })
  const statementRunner = new FakeRunner(reader, 'ZERO')
  statementRunner.prepare = function prepare(sql, parameters) {
    this.prepareCalls.push({ sql, parameters })
    return {
      dispatch: async () => {
        this.dispatchCalls += 1
        this.reader.current = {
          ...pendingPreview(),
          preview: {
            ...pendingPreview().preview,
            createdAt: '2026-10-25T00:00:01.000Z',
            updatedAt: '2026-10-25T00:00:01.000Z',
          },
        }
        return { changes: 0 }
      },
    }
  }
  const { service } = createService({ reader, commandFactory, statementRunner })
  const result = await service.initialize(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'RESOLVED_ZERO_ROWS')
  assert.equal(result.reconciliation.decision, 'CONFIRMED_NOT_COMMITTED')
  assert.equal(result.mayContinueProcessing, false)
  assert.equal(statementRunner.dispatchCalls, 1)
})

test('one immutable command snapshot supplies both SQL and reconciliation', async () => {
  const sourceCommand = {
    photoId: PHOTO_ID,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  }
  let reconciledCommand
  const reader = new StateReader()
  const statementRunner = new FakeRunner(reader, 'ONE')
  const originalPrepare = statementRunner.prepare.bind(statementRunner)
  statementRunner.prepare = (sql, parameters) => {
    sourceCommand.createdAt = '2026-10-25T00:00:02.000Z'
    return originalPrepare(sql, parameters)
  }
  const { service } = createService({
    reader,
    statementRunner,
    commandFactory: { createInitialize: async () => sourceCommand },
    reconciliationOrchestrator: {
      reconcileInitialize: async (command) => {
        reconciledCommand = command
        return { decision: 'CONFIRMED_COMMITTED', safeRetry: 'FORBIDDEN' }
      },
    },
  })
  const result = await service.initialize(PHOTO_ID)
  assert.equal(statementRunner.prepareCalls[0].parameters[0], CREATED_AT)
  assert.equal(reconciledCommand.createdAt, CREATED_AT)
  assert.equal(Object.isFrozen(reconciledCommand), true)
  assert.equal(result.mayContinueProcessing, true)
})

test('malformed command, reconciliation, and runner objects fail closed', async () => {
  const malformedCommand = { photoId: PHOTO_ID, createdAt: CREATED_AT,
    updatedAt: CREATED_AT, extra: true }
  const first = createService({
    commandFactory: { createInitialize: async () => malformedCommand },
  })
  assert.equal((await first.service.initialize(PHOTO_ID)).dispatchOutcome,
    'INPUT_INTEGRITY_FAILURE')
  assert.equal(first.statementRunner.dispatchCalls, 0)

  const reader = new StateReader()
  const malformedRunner = {
    prepare: () => ({ dispatch: async () => ({ changes: 1, extra: true }) }),
  }
  const second = createService({
    reader,
    statementRunner: malformedRunner,
    reconciliationOrchestrator: {
      reconcileInitialize: async () => ({ decision: 'CONFIRMED_COMMITTED', safeRetry: 'ALLOWED' }),
    },
  })
  const result = await second.service.initialize(PHOTO_ID)
  assert.equal(result.dispatchOutcome, 'METADATA_INVALID')
  assert.equal(result.reconciliation.decision, 'DATA_INTEGRITY_FAILURE')
  assert.equal(result.mayContinueProcessing, false)
})

test('service exposes initialize only and has no retry, cleanup, R2, or other mutation', () => {
  const { service } = createService()
  const methods = Object.getOwnPropertyNames(SealedGalleryAdminPreviewInitializeService.prototype)
  assert.deepEqual(methods, ['constructor', 'initialize'])
  for (const forbidden of [
    'retry', 'cleanup', 'put', 'delete', 'ready', 'claim', 'failed', 'retire',
  ]) assert.equal(forbidden in service, false)
})
