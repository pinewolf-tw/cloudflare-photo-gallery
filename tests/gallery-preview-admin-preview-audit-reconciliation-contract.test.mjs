import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { reconcileGalleryAdminPreviewAudit } from '../gallery-preview/functions/_lib/galleryAdminPreviewAuditReconciliationContract.ts'

const PHOTO_ID = 'photo_623e4567-e89b-42d3-a456-426614174001'
const OTHER_PHOTO_ID = 'photo_623e4567-e89b-42d3-a456-426614174002'
const ATTEMPT_ID = 'attempt_623e4567-e89b-42d3-a456-426614174003'
const OTHER_ATTEMPT_ID = 'attempt_623e4567-e89b-42d3-a456-426614174004'
const SHA = 'a'.repeat(64)
const CREATED_AT = '2026-10-26T03:00:00.000Z'
const TIMES = [CREATED_AT, '2026-10-26T03:01:00.000Z', '2026-10-26T03:02:00.000Z', '2026-10-26T03:03:00.000Z']

const transitions = {
  initialize: ['preview.initialized', null, 'PENDING', 1, 0, null],
  claim: ['preview.processing_claimed', 'PENDING', 'PROCESSING', 2, 1, ATTEMPT_ID],
  failed: ['preview.processing_failed', 'PROCESSING', 'FAILED', 2, 2, ATTEMPT_ID],
  ready: ['preview.ready', 'PROCESSING', 'READY', 2, 2, ATTEMPT_ID],
  retirePending: ['preview.retired', 'PENDING', 'RETIRED', 1, 1, null],
  retireProcessing: ['preview.retired', 'PROCESSING', 'RETIRED', 2, 2, ATTEMPT_ID],
  retireFailed: ['preview.retired', 'FAILED', 'RETIRED', 2, 3, ATTEMPT_ID],
}

function ids(index = 0) {
  const suffix = String(index + 10).padStart(12, '0')
  return {
    eventId: `audit_623e4567-e89b-42d3-a456-${suffix}`,
    mutationId: `mutation_623e4567-e89b-42d3-a456-${String(index + 40).padStart(12, '0')}`,
    requestId: `request_623e4567-e89b-42d3-a456-${String(index + 70).padStart(12, '0')}`,
  }
}

function descriptor(kind = 'claim', index = 0, overrides = {}) {
  const [action, beforeStatus, afterStatus, version, revision, attemptId] = transitions[kind]
  return {
    ...ids(index), actorType: 'system', actorId: null, action, photoId: PHOTO_ID,
    attemptId, beforeStatus, afterStatus, version, revision, occurredAt: TIMES[revision],
    ...overrides,
  }
}

function auditRow(value) {
  return {
    eventId: value.eventId, actorType: value.actorType, actorId: value.actorId,
    action: value.action, photoId: value.photoId, requestId: value.requestId,
    mutationId: value.mutationId,
    detailsJson: JSON.stringify({
      attemptId: value.attemptId, beforeStatus: value.beforeStatus,
      afterStatus: value.afterStatus, version: value.version,
      revision: value.revision, mutationId: value.mutationId,
    }),
    createdAt: value.occurredAt,
  }
}

function lookup(value) {
  return value === null ? { kind: 'NOT_FOUND' } : { kind: 'FOUND', value: auditRow(value) }
}

function current(kind = 'claim', latest = descriptor(kind), overrides = {}) {
  const [, , status, version, revision, attemptId] = transitions[kind]
  return {
    photoId: PHOTO_ID, status, attemptId,
    objectKey: attemptId === null ? null : `admin-preview/${PHOTO_ID}/v2/${attemptId}/preview.webp`,
    claimedSourceSha256: attemptId === null ? null : SHA,
    sourceSha256: status === 'READY' ? SHA : null,
    version, revision, createdAt: CREATED_AT, updatedAt: TIMES[revision],
    lastAuditEventId: latest?.eventId ?? null,
    lastActorType: latest?.actorType ?? null,
    lastActorId: latest?.actorId ?? null,
    lastRequestId: latest?.requestId ?? null,
    lastAuditAction: latest?.action ?? null,
    lastMutationId: latest?.mutationId ?? null,
    ...overrides,
  }
}

function history(kind = 'claim', overrides = {}) {
  const value = current(kind)
  if (value.attemptId === null) return null
  return {
    photoId: PHOTO_ID, attemptId: value.attemptId, exactObjectKey: value.objectKey,
    claimedSourceSha256: SHA, sourceSha256: value.sourceSha256,
    attemptStatus: value.status, version: value.version,
    createdAt: TIMES[1], updatedAt: value.updatedAt,
    completedAt: value.status === 'READY' ? value.updatedAt : null,
    ...overrides,
  }
}

function command(target, expectedKind = null) {
  return {
    target,
    expectedCurrent: expectedKind === null ? null : current(expectedKind, null),
    expectedHistory: expectedKind === null ? null : history(expectedKind),
  }
}

function evidence(kind, target = descriptor(kind), overrides = {}) {
  const currentValue = current(kind, target)
  return {
    kind: 'READ_RESULT', current: currentValue, history: history(kind),
    targetAudit: lookup(target), latestAudit: lookup(target), mutationAudit: lookup(target),
    auditedChain: [auditRow(target)], ...overrides,
  }
}

function outcome(commandValue, evidenceValue) {
  return reconcileGalleryAdminPreviewAudit(commandValue, evidenceValue)
}

function assertOutcome(value, expected) {
  assert.deepEqual(value, { outcome: expected, safeRetry: 'FORBIDDEN', cleanupAllowed: false })
  assert.equal(Object.isFrozen(value), true)
}

for (const [name, kind] of [
  ['Initialize', 'initialize'], ['Claim', 'claim'], ['FAILED', 'failed'],
  ['RETIRE', 'retireProcessing'], ['READY', 'ready'],
]) {
  test(`exact ${name} mutation is confirmed committed`, () => {
    const target = descriptor(kind)
    assertOutcome(outcome(command(target), evidence(kind, target)), 'CONFIRMED_COMMITTED')
  })
}

test('exact unchanged pre-state with absent target identities is confirmed not committed', () => {
  const target = descriptor('claim')
  const before = current('initialize', descriptor('initialize', 9))
  assertOutcome(outcome({ target, expectedCurrent: before, expectedHistory: null }, {
    kind: 'READ_RESULT', current: before, history: null,
    targetAudit: lookup(null), latestAudit: lookup(descriptor('initialize', 9)),
    mutationAudit: lookup(null), auditedChain: [],
  }), 'CONFIRMED_NOT_COMMITTED')
})

test('target Audit missing while Current points to it is integrity mismatch', () => {
  const target = descriptor('claim')
  assertOutcome(outcome(command(target), evidence('claim', target, {
    targetAudit: lookup(null), latestAudit: lookup(null), mutationAudit: lookup(null),
  })), 'INTEGRITY_MISMATCH')
})

test('mutation ID collision is integrity mismatch', () => {
  const target = descriptor('claim')
  const collision = descriptor('claim', 1)
  collision.mutationId = target.mutationId
  assertOutcome(outcome(command(target), evidence('claim', target, {
    mutationAudit: lookup(collision),
  })), 'INTEGRITY_MISMATCH')
})

test('event ID collision across photos is integrity mismatch', () => {
  const target = descriptor('claim')
  const collision = descriptor('claim', 0, { photoId: OTHER_PHOTO_ID })
  assertOutcome(outcome(command(target), evidence('claim', target, {
    targetAudit: lookup(collision),
  })), 'INTEGRITY_MISMATCH')
})

test('valid old Audit fencing retained across an unaudited FAILED transition is stale', () => {
  const target = descriptor('claim')
  const staleCurrent = current('failed', target)
  assertOutcome(outcome(command(target), evidence('claim', target, {
    current: staleCurrent, history: history('failed'), latestAudit: lookup(target),
  })), 'STALE_AUDIT_FENCING')
})

test('missing latest Audit is integrity mismatch', () => {
  const target = descriptor('claim')
  assertOutcome(outcome(command(target), evidence('claim', target, {
    latestAudit: lookup(null),
  })), 'INTEGRITY_MISMATCH')
})

test('invalid latest Audit details fail closed', () => {
  const target = descriptor('claim')
  const malformed = auditRow(target); malformed.detailsJson = '{"unexpected":true}'
  assertOutcome(outcome(command(target), evidence('claim', target, {
    latestAudit: { kind: 'FOUND', value: malformed },
  })), 'INTEGRITY_MISMATCH')
})

test('wrong action is rejected', () => {
  const target = descriptor('claim')
  const row = auditRow(target); row.action = 'preview.ready'
  assertOutcome(outcome(command(target), evidence('claim', target, {
    targetAudit: { kind: 'FOUND', value: row },
  })), 'INTEGRITY_MISMATCH')
})

test('wrong actor is rejected', () => {
  const target = descriptor('claim')
  const row = auditRow(target); row.actorType = 'admin'; row.actorId = 'admin@example.com'
  assertOutcome(outcome(command(target), evidence('claim', target, {
    targetAudit: { kind: 'FOUND', value: row },
  })), 'INTEGRITY_MISMATCH')
})

test('wrong request ID is rejected', () => {
  const target = descriptor('claim')
  const row = auditRow(target); row.requestId = 'request_wrong_0000000000000000'
  assertOutcome(outcome(command(target), evidence('claim', target, {
    targetAudit: { kind: 'FOUND', value: row },
  })), 'INTEGRITY_MISMATCH')
})

test('wrong attempt ID is rejected', () => {
  const target = descriptor('claim')
  const row = auditRow(target)
  row.detailsJson = JSON.stringify({ ...JSON.parse(row.detailsJson), attemptId: OTHER_ATTEMPT_ID })
  assertOutcome(outcome(command(target), evidence('claim', target, {
    targetAudit: { kind: 'FOUND', value: row },
  })), 'INTEGRITY_MISMATCH')
})

test('wrong version or revision is rejected', () => {
  const target = descriptor('claim')
  for (const patch of [{ version: 3 }, { revision: 2 }]) {
    const row = auditRow(target); row.detailsJson = JSON.stringify({ ...JSON.parse(row.detailsJson), ...patch })
    assertOutcome(outcome(command(target), evidence('claim', target, {
      targetAudit: { kind: 'FOUND', value: row },
    })), 'INTEGRITY_MISMATCH')
  }
})

test('wrong timestamp is rejected', () => {
  const target = descriptor('claim')
  const row = auditRow(target); row.createdAt = 'not-a-timestamp'
  assertOutcome(outcome(command(target), evidence('claim', target, {
    targetAudit: { kind: 'FOUND', value: row },
  })), 'INTEGRITY_MISMATCH')
})

test('History identity mismatch is rejected', () => {
  const target = descriptor('claim')
  assertOutcome(outcome(command(target), evidence('claim', target, {
    history: history('claim', { attemptId: OTHER_ATTEMPT_ID }),
  })), 'INTEGRITY_MISMATCH')
})

test('legacy unaudited target state remains ambiguous', () => {
  const target = descriptor('claim')
  assertOutcome(outcome(command(target, 'initialize'), {
    kind: 'READ_RESULT', current: current('claim', null), history: history('claim'),
    targetAudit: lookup(null), latestAudit: lookup(null), mutationAudit: lookup(null), auditedChain: [],
  }), 'AMBIGUOUS_OUTCOME')
})

test('complete audited descendant chain confirms the target mutation', () => {
  const claim = descriptor('claim', 0)
  const failed = descriptor('failed', 1)
  const retired = descriptor('retireFailed', 2)
  const finalCurrent = current('retireFailed', retired)
  assertOutcome(outcome(command(claim), {
    kind: 'READ_RESULT', current: finalCurrent, history: history('retireFailed'),
    targetAudit: lookup(claim), latestAudit: lookup(retired), mutationAudit: lookup(claim),
    auditedChain: [auditRow(claim), auditRow(failed), auditRow(retired)],
  }), 'CONFIRMED_COMMITTED')
})

test('missing intermediate descendant cannot confirm committed', () => {
  const claim = descriptor('claim', 0)
  const retired = descriptor('retireFailed', 2)
  assertOutcome(outcome(command(claim), {
    kind: 'READ_RESULT', current: current('retireFailed', retired), history: history('retireFailed'),
    targetAudit: lookup(claim), latestAudit: lookup(retired), mutationAudit: lookup(claim),
    auditedChain: [auditRow(claim), auditRow(retired)],
  }), 'INTEGRITY_MISMATCH')
})

test('invalid descendant transition is integrity mismatch', () => {
  const claim = descriptor('claim', 0)
  const invalid = descriptor('ready', 1, { beforeStatus: 'FAILED' })
  assertOutcome(outcome(command(claim), {
    kind: 'READ_RESULT', current: current('ready', invalid), history: history('ready'),
    targetAudit: lookup(claim), latestAudit: lookup(invalid), mutationAudit: lookup(claim),
    auditedChain: [auditRow(claim), auditRow(invalid)],
  }), 'INTEGRITY_MISMATCH')
})

test('unrelated concurrent mutation remains ambiguous', () => {
  const target = descriptor('claim')
  const other = descriptor('claim', 3, { attemptId: OTHER_ATTEMPT_ID })
  assertOutcome(outcome(command(target, 'initialize'), {
    kind: 'READ_RESULT', current: current('claim', other, {
      attemptId: OTHER_ATTEMPT_ID,
      objectKey: `admin-preview/${PHOTO_ID}/v2/${OTHER_ATTEMPT_ID}/preview.webp`,
    }), history: history('claim', {
      attemptId: OTHER_ATTEMPT_ID,
      exactObjectKey: `admin-preview/${PHOTO_ID}/v2/${OTHER_ATTEMPT_ID}/preview.webp`,
    }), targetAudit: lookup(null), latestAudit: lookup(other), mutationAudit: lookup(null),
    auditedChain: [auditRow(other)],
  }), 'AMBIGUOUS_OUTCOME')
})

test('commit-then-throw report cannot weaken exact committed evidence', () => {
  const target = descriptor('ready')
  assertOutcome(outcome(command(target), evidence('ready', target)), 'CONFIRMED_COMMITTED')
})

test('commit-then-throw with incomplete evidence remains ambiguous', () => {
  const target = descriptor('ready')
  assertOutcome(outcome(command(target, 'claim'), {
    kind: 'READ_RESULT', current: current('ready', null), history: history('ready'),
    targetAudit: lookup(null), latestAudit: lookup(null), mutationAudit: lookup(null), auditedChain: [],
  }), 'AMBIGUOUS_OUTCOME')
})

test('authoritative read failure has a distinct fail-closed outcome', () => {
  assertOutcome(outcome(command(descriptor('claim')), { kind: 'READ_UNAVAILABLE' }),
    'AUTHORITATIVE_READ_UNAVAILABLE')
})

test('partial evidence fails closed as integrity mismatch', () => {
  assertOutcome(outcome(command(descriptor('claim')), {
    kind: 'READ_RESULT', current: null,
  }), 'INTEGRITY_MISMATCH')
})

test('hostile Proxy and getter evidence fail closed', () => {
  const target = descriptor('claim')
  const getter = evidence('claim', target)
  Object.defineProperty(getter, 'current', { enumerable: true, get() { throw new Error('getter') } })
  for (const hostile of [
    getter,
    new Proxy(evidence('claim', target), { ownKeys() { throw new Error('proxy') } }),
    new Proxy(evidence('claim', target), { getPrototypeOf() { throw new Error('proxy') } }),
  ]) assertOutcome(outcome(command(target), hostile), 'INTEGRITY_MISMATCH')
})

test('descriptor snapshots do not retain caller mutable references', () => {
  const target = descriptor('claim')
  const input = evidence('claim', target)
  const first = outcome(command(target), input)
  input.current.status = 'FAILED'
  input.auditedChain.length = 0
  assertOutcome(first, 'CONFIRMED_COMMITTED')
})

test('extra missing symbol and abnormal prototype fields are rejected', () => {
  const target = descriptor('claim')
  for (const bad of [
    { ...evidence('claim', target), extra: true },
    { ...evidence('claim', target), [Symbol('bad')]: true },
    Object.assign(Object.create(null), evidence('claim', target)),
  ]) assertOutcome(outcome(command(target), bad), 'INTEGRITY_MISMATCH')
})

test('malformed JSON and unexpected details fields are rejected', () => {
  const target = descriptor('claim')
  for (const detailsJson of ['{', JSON.stringify({ ...JSON.parse(auditRow(target).detailsJson), secret: true })]) {
    const row = auditRow(target); row.detailsJson = detailsJson
    assertOutcome(outcome(command(target), evidence('claim', target, {
      targetAudit: { kind: 'FOUND', value: row },
    })), 'INTEGRITY_MISMATCH')
  }
})

test('results never authorize retry cleanup FAILED RETIRE or R2 deletion', () => {
  const source = outcome(command(descriptor('claim')), { kind: 'READ_UNAVAILABLE' })
  assert.deepEqual(Object.keys(source), ['outcome', 'safeRetry', 'cleanupAllowed'])
  assert.equal('mayFail' in source, false); assert.equal('mayRetire' in source, false)
  assert.equal('deleteR2' in source, false); assert.equal('capability' in source, false)
})

test('contract source has no SQL Runtime mutation or network dependency', async () => {
  const source = await readFile(new URL(
    '../gallery-preview/functions/_lib/galleryAdminPreviewAuditReconciliationContract.ts',
    import.meta.url,
  ), 'utf8')
  assert.doesNotMatch(source, /\b(?:SELECT|INSERT|UPDATE|DELETE)\b/u)
  assert.doesNotMatch(source, /D1Database|R2Bucket|\bRequest\b|\bResponse\b|fetch\s*\(/u)
})
