import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createGalleryAdminPreviewWorkflowCoordinator,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewWorkflowCoordinator.ts'
import {
  GalleryAdminPreviewSealedProcessorError,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewSealedProcessor.ts'
import {
  GalleryAdminPreviewSealedPublisherError,
} from '../gallery-preview/functions/_lib/galleryAdminPreviewSealedPublisher.ts'

const PHOTO_ID = 'photo_123e4567-e89b-42d3-a456-426614174000'
const committed = Object.freeze({ decision: 'CONFIRMED_COMMITTED', safeRetry: 'FORBIDDEN' })
const TIMESTAMP = '2026-01-01T00:00:00.000Z'

function validPendingResult(current = validPendingCurrent()) {
  return Object.freeze({
    kind: 'FOUND',
    source: Object.freeze({
      photoId: PHOTO_ID,
      photoStatus: 'pending',
      originalObjectKey: `original/${PHOTO_ID}`,
      originalSha256: 'a'.repeat(64),
      originalMimeType: 'image/jpeg',
    }),
    current,
  })
}

function validPendingCurrent() {
  return Object.freeze({
    revision: 0,
    preview: Object.freeze({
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
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
      completedAt: null,
    }),
    history: null,
  })
}

function validClaim(overrides = {}) {
  return Object.freeze({
    dispatchOutcome: 'RESOLVED_ONE_ROW',
    reconciliation: committed,
    mayContinueProcessing: true,
    safeRetry: 'FORBIDDEN',
    cleanupAllowed: false,
    ...overrides,
  })
}

function validReady(overrides = {}) {
  return Object.freeze({
    outcome: 'READY_CONFIRMED',
    readyConfirmed: true,
    safeRetry: 'FORBIDDEN',
    cleanupAllowed: false,
    ...overrides,
  })
}

function validInitialize(overrides = {}) {
  return Object.freeze({
    dispatchOutcome: 'RESOLVED_ONE_ROW',
    reconciliation: committed,
    mayContinueProcessing: true,
    safeRetry: 'FORBIDDEN',
    cleanupAllowed: false,
    ...overrides,
  })
}

function fixture(overrides = {}) {
  const calls = []
  const processingCapability = Object.freeze({ kind: 'processor-capability' })
  const publicationCapability = Object.freeze({ kind: 'publisher-capability' })
  const dependencies = {
    pendingReader: {
      async getPendingPhotoForPreview(photoId) {
        calls.push(['read', photoId])
        return validPendingResult()
      },
    },
    initializeService: {
      async initialize(photoId) {
        calls.push(['initialize', photoId])
        return validInitialize()
      },
    },
    claimService: {
      async claim(photoId) {
        calls.push(['claim', photoId])
        return validClaim()
      },
    },
    processor: {
      async process(photoId) {
        calls.push(['process', photoId])
        return processingCapability
      },
    },
    publisher: {
      async publish(capability) {
        calls.push(['publish', capability])
        assert.equal(capability, processingCapability)
        return publicationCapability
      },
    },
    readyService: {
      async ready(capability) {
        calls.push(['ready', capability])
        assert.equal(capability, publicationCapability)
        return validReady()
      },
    },
    ...overrides,
  }
  return {
    calls,
    processingCapability,
    publicationCapability,
    coordinator: createGalleryAdminPreviewWorkflowCoordinator(dependencies),
  }
}

test('runs Claim Process Publish READY once in order and preserves capability identity', async () => {
  const value = fixture()
  assert.deepEqual(await value.coordinator.run(PHOTO_ID), {
    outcome: 'READY_CONFIRMED', safeRetry: 'FORBIDDEN', cleanupAllowed: false,
  })
  assert.deepEqual(value.calls, [
    ['read', PHOTO_ID],
    ['claim', PHOTO_ID],
    ['process', PHOTO_ID],
    ['publish', value.processingCapability],
    ['ready', value.publicationCapability],
  ])
})

test('unconfirmed Claim stops before Processor Publisher and READY', async () => {
  const calls = []
  const value = fixture({ claimService: { async claim() {
    calls.push('claim')
    return validClaim({
      dispatchOutcome: 'RESOLVED_ZERO_ROWS',
      reconciliation: Object.freeze({ decision: 'CONFIRMED_NOT_COMMITTED', safeRetry: 'FORBIDDEN' }),
      mayContinueProcessing: false,
    })
  } } })
  assert.equal((await value.coordinator.run(PHOTO_ID)).outcome, 'CLAIM_NOT_CONFIRMED')
  assert.deepEqual(calls, ['claim'])
  assert.deepEqual(value.calls, [['read', PHOTO_ID]])
})

test('fixed diagnostics distinguish pending read and initialization failure stages without side effects', async () => {
  const scenarios = [
    {
      category: 'PENDING_READ_FAILURE',
      override: { pendingReader: { async getPendingPhotoForPreview() { throw new Error('PRIVATE_SQL') } } },
    },
    {
      category: 'PENDING_INTEGRITY_FAILURE',
      override: { pendingReader: { async getPendingPhotoForPreview() { return { private: 'PRIVATE_ROW' } } } },
    },
    {
      category: 'INITIALIZATION_SERVICE_EXCEPTION',
      override: {
        pendingReader: { async getPendingPhotoForPreview() { return validPendingResult(null) } },
        initializeService: { async initialize() { throw new Error('PRIVATE_SERVICE_DETAIL') } },
      },
    },
    {
      category: 'INITIALIZATION_EXECUTION_EXCEPTION',
      override: {
        pendingReader: { async getPendingPhotoForPreview() { return validPendingResult(null) } },
        initializeService: { async initialize() {
        return validInitialize({
          dispatchOutcome: 'EXECUTION_EXCEPTION',
          reconciliation: Object.freeze({ decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN' }),
          mayContinueProcessing: false,
        })
        } },
      },
    },
    {
      category: 'INITIALIZATION_METADATA_INVALID',
      override: {
        pendingReader: { async getPendingPhotoForPreview() { return validPendingResult(null) } },
        initializeService: { async initialize() {
        return validInitialize({
          dispatchOutcome: 'METADATA_INVALID',
          reconciliation: Object.freeze({ decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN' }),
          mayContinueProcessing: false,
        })
        } },
      },
    },
    {
      category: 'INITIALIZATION_DISPATCH_UNKNOWN',
      override: {
        pendingReader: { async getPendingPhotoForPreview() { return validPendingResult(null) } },
        initializeService: { async initialize() {
        return validInitialize({
          dispatchOutcome: 'OUTCOME_UNKNOWN',
          reconciliation: Object.freeze({ decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN' }),
          mayContinueProcessing: false,
        })
        } },
      },
    },
    {
      category: 'INITIALIZATION_RECONCILIATION_AMBIGUOUS',
      override: {
        pendingReader: { async getPendingPhotoForPreview() { return validPendingResult(null) } },
        initializeService: { async initialize() {
        return validInitialize({
          dispatchOutcome: 'RESOLVED_ONE_ROW',
          reconciliation: Object.freeze({ decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN' }),
          mayContinueProcessing: false,
        })
        } },
      },
    },
    {
      category: 'INITIALIZATION_INTEGRITY_FAILURE',
      override: {
        pendingReader: { async getPendingPhotoForPreview() { return validPendingResult(null) } },
        initializeService: { async initialize() { return { private: 'PRIVATE_OBJECT_KEY' } } },
      },
    },
  ]

  for (const scenario of scenarios) {
    const diagnostics = []
    const value = fixture({
      ...scenario.override,
      reportDiagnostic: (category) => diagnostics.push(category),
    })
    const response = await value.coordinator.run(PHOTO_ID)
    assert.equal(response.safeRetry, 'FORBIDDEN')
    assert.equal(response.cleanupAllowed, false)
    assert.deepEqual(diagnostics, [scenario.category])
    assert.equal(JSON.stringify(diagnostics).includes('PRIVATE'), false)
    assert.equal(value.calls.some(([stage]) => ['claim', 'process', 'publish', 'ready'].includes(stage)), false)
  }
})

test('diagnostic reporter failures never change the workflow result', async () => {
  const value = fixture({
    pendingReader: { async getPendingPhotoForPreview() { throw new Error('read failed') } },
    reportDiagnostic: () => { throw new Error('logger failed') },
  })
  assert.deepEqual(await value.coordinator.run(PHOTO_ID), {
    outcome: 'OUTCOME_UNKNOWN', safeRetry: 'FORBIDDEN', cleanupAllowed: false,
  })
})

test('ambiguous and malformed Claim results fail closed without downstream calls', async () => {
  for (const claimResult of [
    validClaim({ dispatchOutcome: 'OUTCOME_UNKNOWN', reconciliation: Object.freeze({ decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN' }), mayContinueProcessing: false }),
    { ...validClaim(), safeRetry: 'SAME_COMMAND_ONLY' },
    { ...validClaim(), extra: true },
  ]) {
    const value = fixture({ claimService: { async claim() { return claimResult } } })
    const actual = await value.coordinator.run(PHOTO_ID)
    assert.equal(actual.outcome, claimResult.dispatchOutcome === 'OUTCOME_UNKNOWN'
      ? 'OUTCOME_UNKNOWN' : 'DATA_INTEGRITY_FAILURE')
    assert.deepEqual(value.calls, [['read', PHOTO_ID]])
  }
})

test('Processor failures stop Publisher and READY without FAILED RETIRE retry or cleanup', async () => {
  for (const [error, outcome] of [
    [new GalleryAdminPreviewSealedProcessorError('STATE_CHANGED'), 'STATE_CHANGED'],
    [new GalleryAdminPreviewSealedProcessorError('PROCESSING_UNAVAILABLE'), 'OUTCOME_UNKNOWN'],
    [new GalleryAdminPreviewSealedProcessorError('DATA_INTEGRITY_FAILURE'), 'DATA_INTEGRITY_FAILURE'],
    [new Error('private worker detail'), 'OUTCOME_UNKNOWN'],
  ]) {
    let processCalls = 0
    const value = fixture({ processor: { async process() { processCalls += 1; throw error } } })
    assert.deepEqual(await value.coordinator.run(PHOTO_ID), {
      outcome, safeRetry: 'FORBIDDEN', cleanupAllowed: false,
    })
    assert.equal(processCalls, 1)
    assert.deepEqual(value.calls, [['read', PHOTO_ID], ['claim', PHOTO_ID]])
  }
})

test('malformed Processor and Publisher capability results stop before the next dependency', async () => {
  const malformedProcessor = fixture({ processor: { async process() { return null } } })
  assert.equal((await malformedProcessor.coordinator.run(PHOTO_ID)).outcome, 'DATA_INTEGRITY_FAILURE')
  assert.deepEqual(malformedProcessor.calls, [['read', PHOTO_ID], ['claim', PHOTO_ID]])

  const malformedPublisher = fixture({ publisher: { async publish(capability) {
    assert.equal(capability, malformedPublisher.processingCapability)
    return 'not-a-capability'
  } } })
  assert.equal((await malformedPublisher.coordinator.run(PHOTO_ID)).outcome, 'DATA_INTEGRITY_FAILURE')
  assert.deepEqual(malformedPublisher.calls, [['read', PHOTO_ID], ['claim', PHOTO_ID], ['process', PHOTO_ID]])
})

test('Publisher unknown and exact mismatch stop READY and never retry', async () => {
  for (const [error, outcome] of [
    [new GalleryAdminPreviewSealedPublisherError('PUT_OUTCOME_UNKNOWN'), 'OUTCOME_UNKNOWN'],
    [new GalleryAdminPreviewSealedPublisherError('PUT_REJECTED_BEFORE_WRITE'), 'STATE_CHANGED'],
    [new Error('private R2 detail'), 'OUTCOME_UNKNOWN'],
  ]) {
    let publishCalls = 0
    const value = fixture({ publisher: { async publish(capability) {
      publishCalls += 1
      assert.equal(capability, value.processingCapability)
      throw error
    } } })
    assert.equal((await value.coordinator.run(PHOTO_ID)).outcome, outcome)
    assert.equal(publishCalls, 1)
    assert.deepEqual(value.calls, [['read', PHOTO_ID], ['claim', PHOTO_ID], ['process', PHOTO_ID]])
  }
})

test('READY state changes unknown outcomes and malformed results remain fail closed', async () => {
  for (const [readyResult, outcome] of [
    [validReady({ outcome: 'STATE_CHANGED', readyConfirmed: false }), 'STATE_CHANGED'],
    [validReady({ outcome: 'D1_OUTCOME_UNKNOWN', readyConfirmed: false }), 'OUTCOME_UNKNOWN'],
    [validReady({ outcome: 'DATA_INTEGRITY_FAILURE', readyConfirmed: false }), 'DATA_INTEGRITY_FAILURE'],
    [validReady({ outcome: 'READY_CONFIRMED', readyConfirmed: false }), 'DATA_INTEGRITY_FAILURE'],
  ]) {
    let readyCalls = 0
    const value = fixture({ readyService: { async ready(capability) {
      readyCalls += 1
      assert.equal(capability, value.publicationCapability)
      return readyResult
    } } })
    assert.equal((await value.coordinator.run(PHOTO_ID)).outcome, outcome)
    assert.equal(readyCalls, 1)
    assert.equal(value.calls.filter(([name]) => name === 'claim').length, 1)
    assert.equal(value.calls.filter(([name]) => name === 'process').length, 1)
    assert.equal(value.calls.filter(([name]) => name === 'publish').length, 1)
  }
})

test('dependency throws are contained and never leak internal exceptions', async () => {
  for (const [key, expected] of [
    ['pendingReader', 'OUTCOME_UNKNOWN'],
    ['claimService', 'OUTCOME_UNKNOWN'],
    ['processor', 'OUTCOME_UNKNOWN'],
    ['publisher', 'OUTCOME_UNKNOWN'],
    ['readyService', 'OUTCOME_UNKNOWN'],
  ]) {
    const method = {
      pendingReader: 'getPendingPhotoForPreview', claimService: 'claim', processor: 'process',
      publisher: 'publish', readyService: 'ready',
    }[key]
    const value = fixture({ [key]: { async [method]() { throw new Error('sensitive internal detail') } } })
    assert.equal((await value.coordinator.run(PHOTO_ID)).outcome, expected)
  }
})

test('invalid photo ID is rejected before any dependency call', async () => {
  const value = fixture()
  assert.deepEqual(await value.coordinator.run('photo_NOT_CANONICAL'), {
    outcome: 'DATA_INTEGRITY_FAILURE', safeRetry: 'FORBIDDEN', cleanupAllowed: false,
  })
  assert.equal(value.calls.length, 0)
})

test('missing malformed accessor symbol extra dependency and hostile reflection fail closed', () => {
  const valid = {
    pendingReader: { getPendingPhotoForPreview() {} }, initializeService: { initialize() {} },
    claimService: { claim() {} }, processor: { process() {} },
    publisher: { publish() {} }, readyService: { ready() {} },
  }
  for (const invalid of [
    {},
    { ...valid, extra: true },
    Object.assign(Object.create(null), valid),
    { ...valid, [Symbol('hidden')]: true },
    Object.defineProperty({ ...valid }, 'processor', { enumerable: true, get() { throw new Error('getter') } }),
    new Proxy(valid, { ownKeys() { throw new Error('reflection') } }),
  ]) {
    assert.throws(() => createGalleryAdminPreviewWorkflowCoordinator(invalid), {
      name: 'TypeError', message: 'Trusted Gallery Admin Preview workflow dependencies are required.',
    })
  }
})

test('public surface and result expose no capability dependency mutation retry cleanup or secret', async () => {
  const value = fixture()
  assert.deepEqual(Object.keys(value.coordinator), ['run'])
  assert.deepEqual(Object.keys(await value.coordinator.run(PHOTO_ID)), ['outcome', 'safeRetry', 'cleanupAllowed'])
  for (const forbidden of [
    'pendingReader', 'initializeService', 'claimService', 'processor', 'publisher', 'readyService',
    'verify', 'read', 'failed', 'retire',
    'cleanup', 'delete', 'retry', 'capability', 'sha256', 'objectKey', 'attemptId', 'sql',
  ]) assert.equal(forbidden in value.coordinator, false)
})

test('missing Current initializes once before Claim and preserves the existing capability chain', async () => {
  const value = fixture({
    pendingReader: { async getPendingPhotoForPreview(photoId) {
      value.calls.push(['read', photoId])
      return validPendingResult(null)
    } },
    initializeService: { async initialize(photoId) {
      value.calls.push(['initialize', photoId])
      return validInitialize()
    } },
  })
  assert.equal((await value.coordinator.run(PHOTO_ID)).outcome, 'READY_CONFIRMED')
  assert.deepEqual(value.calls, [
    ['read', PHOTO_ID], ['initialize', PHOTO_ID], ['claim', PHOTO_ID], ['process', PHOTO_ID],
    ['publish', value.processingCapability], ['ready', value.publicationCapability],
  ])
})

test('existing valid PENDING skips Initialize and claims exactly once', async () => {
  let initializeCalls = 0
  const value = fixture({ initializeService: { async initialize() {
    initializeCalls += 1
    return validInitialize()
  } } })
  assert.equal((await value.coordinator.run(PHOTO_ID)).outcome, 'READY_CONFIRMED')
  assert.equal(initializeCalls, 0)
  assert.equal(value.calls.filter(([name]) => name === 'claim').length, 1)
})

test('Initialize non-confirmed malformed and thrown outcomes never call Claim', async () => {
  const cases = [
    [validInitialize({
      dispatchOutcome: 'RESOLVED_ZERO_ROWS',
      reconciliation: Object.freeze({ decision: 'CONFIRMED_NOT_COMMITTED', safeRetry: 'FORBIDDEN' }),
      mayContinueProcessing: false,
    }), 'INITIALIZE_NOT_CONFIRMED'],
    [validInitialize({
      dispatchOutcome: 'OUTCOME_UNKNOWN',
      reconciliation: Object.freeze({ decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN' }),
      mayContinueProcessing: false,
    }), 'OUTCOME_UNKNOWN'],
    [{ ...validInitialize(), extra: true }, 'DATA_INTEGRITY_FAILURE'],
  ]
  for (const [initializeResult, outcome] of cases) {
    let claimCalls = 0
    const value = fixture({
      pendingReader: { async getPendingPhotoForPreview() { return validPendingResult(null) } },
      initializeService: { async initialize() { return initializeResult } },
      claimService: { async claim() { claimCalls += 1; return validClaim() } },
    })
    assert.equal((await value.coordinator.run(PHOTO_ID)).outcome, outcome)
    assert.equal(claimCalls, 0)
  }
  let claimCalls = 0
  const thrown = fixture({
    pendingReader: { async getPendingPhotoForPreview() { return validPendingResult(null) } },
    initializeService: { async initialize() { throw new Error('private D1 detail') } },
    claimService: { async claim() { claimCalls += 1; return validClaim() } },
  })
  assert.equal((await thrown.coordinator.run(PHOTO_ID)).outcome, 'OUTCOME_UNKNOWN')
  assert.equal(claimCalls, 0)
})

test('ineligible malformed or changed pre-read state performs zero mutation', async () => {
  const invalidCurrent = Object.freeze({ ...validPendingCurrent(), revision: 1 })
  for (const [readResult, outcome] of [
    [Object.freeze({ kind: 'NOT_FOUND_OR_NOT_ELIGIBLE' }), 'STATE_CHANGED'],
    [validPendingResult(invalidCurrent), 'STATE_CHANGED'],
    [{ ...validPendingResult(), extra: true }, 'DATA_INTEGRITY_FAILURE'],
  ]) {
    let mutations = 0
    const value = fixture({
      pendingReader: { async getPendingPhotoForPreview() { return readResult } },
      initializeService: { async initialize() { mutations += 1; return validInitialize() } },
      claimService: { async claim() { mutations += 1; return validClaim() } },
    })
    assert.equal((await value.coordinator.run(PHOTO_ID)).outcome, outcome)
    assert.equal(mutations, 0)
  }
})

test('hostile pre-read descriptors proxies symbols and prototypes fail closed before mutation', async () => {
  const hostile = [
    Object.defineProperty({ ...validPendingResult() }, 'current', {
      enumerable: true, get() { throw new Error('getter') },
    }),
    { ...validPendingResult(), [Symbol('hidden')]: true },
    Object.assign(Object.create(null), validPendingResult()),
    new Proxy(validPendingResult(), { ownKeys() { throw new Error('reflection') } }),
  ]
  for (const readResult of hostile) {
    let mutations = 0
    const value = fixture({
      pendingReader: { async getPendingPhotoForPreview() { return readResult } },
      initializeService: { async initialize() { mutations += 1; return validInitialize() } },
      claimService: { async claim() { mutations += 1; return validClaim() } },
    })
    assert.equal((await value.coordinator.run(PHOTO_ID)).outcome, 'DATA_INTEGRITY_FAILURE')
    assert.equal(mutations, 0)
  }
})

test('pre-read uses descriptor values and never invokes hostile property getters', async () => {
  let propertyGets = 0
  const readResult = new Proxy(validPendingResult(), {
    get(_target, key) {
      if (key === 'then') return undefined
      propertyGets += 1
      throw new Error('property access must not occur')
    },
  })
  const value = fixture({ pendingReader: { async getPendingPhotoForPreview() { return readResult } } })
  assert.equal((await value.coordinator.run(PHOTO_ID)).outcome, 'READY_CONFIRMED')
  assert.equal(propertyGets, 0)
})

test('Claim failure never falls back to Initialize', async () => {
  let initializeCalls = 0
  const value = fixture({
    initializeService: { async initialize() { initializeCalls += 1; return validInitialize() } },
    claimService: { async claim() {
      return validClaim({
        dispatchOutcome: 'RESOLVED_ZERO_ROWS',
        reconciliation: Object.freeze({ decision: 'CONFIRMED_NOT_COMMITTED', safeRetry: 'FORBIDDEN' }),
        mayContinueProcessing: false,
      })
    } },
  })
  assert.equal((await value.coordinator.run(PHOTO_ID)).outcome, 'CLAIM_NOT_CONFIRMED')
  assert.equal(initializeCalls, 0)
})
