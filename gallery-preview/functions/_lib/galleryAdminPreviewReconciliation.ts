import {
  buildGalleryAdminPreviewObjectKey,
  isCanonicalGalleryAdminPreviewAttemptId,
  isCanonicalGalleryPhotoId,
  isGalleryAdminPreviewReady,
  parseGalleryAdminPreviewMetadataRow,
  type GalleryAdminPreviewMetadataRow,
} from './galleryAdminPreviewModel.ts'
import type {
  GalleryAdminPreviewAttemptHistory,
  GalleryAdminPreviewCurrentState,
  GetCurrentPreviewStateResult,
} from './galleryAdminPreviewRepository.ts'

export type GalleryAdminPreviewReconciliationDecision =
  | 'CONFIRMED_COMMITTED'
  | 'CONFIRMED_NOT_COMMITTED'
  | 'STILL_AMBIGUOUS'
  | 'DATA_INTEGRITY_FAILURE'

export type GalleryAdminPreviewSafeRetry = 'FORBIDDEN' | 'SAME_COMMAND_ONLY'

export interface GalleryAdminPreviewReconciliationResult {
  readonly decision: GalleryAdminPreviewReconciliationDecision
  readonly safeRetry: GalleryAdminPreviewSafeRetry
}

export type GalleryAdminPreviewReadEvidence =
  | { readonly kind: 'READ_RESULT'; readonly result: GetCurrentPreviewStateResult }
  | { readonly kind: 'READ_UNAVAILABLE' }
  | { readonly kind: 'DATA_INTEGRITY_FAILURE' }

export type UntrustedExecutorReport =
  | 'NONE'
  | 'PRE_DISPATCH_REPORTED'
  | 'ROLLBACK_REPORTED'
  | 'COMMIT_THEN_THROW_REPORTED'
  | 'CAS_ZERO_ROW_REPORTED'

interface CommandBase {
  readonly photoId: string
  readonly executorReport?: UntrustedExecutorReport
}

export interface InitializePendingCommand extends CommandBase {
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ClaimProcessingCommand extends CommandBase {
  readonly expectedCreatedAt: string
  readonly attemptId: string
  readonly exactObjectKey: string
  readonly claimedSourceSha256: string
  readonly updatedAt: string
}

export interface CompleteReadyCommand extends CommandBase {
  readonly expectedCreatedAt: string
  readonly attemptCreatedAt: string
  readonly attemptId: string
  readonly exactObjectKey: string
  readonly sourceSha256: string
  readonly mimeType: 'image/webp'
  readonly byteLength: number
  readonly width: number
  readonly height: number
  readonly completedAt: string
  readonly updatedAt: string
}

export interface CompleteFailedCommand extends CommandBase {
  readonly expectedCreatedAt: string
  readonly attemptCreatedAt: string
  readonly attemptId: string
  readonly exactObjectKey: string
  readonly errorCode: string
  readonly updatedAt: string
}

export interface RetirePreviewCommand extends CommandBase {
  readonly expected: GalleryAdminPreviewCurrentState
  readonly updatedAt: string
}

const COMMITTED = Object.freeze({
  decision: 'CONFIRMED_COMMITTED', safeRetry: 'FORBIDDEN',
} as const)
const NOT_COMMITTED = Object.freeze({
  decision: 'CONFIRMED_NOT_COMMITTED', safeRetry: 'FORBIDDEN',
} as const)
const AMBIGUOUS = Object.freeze({
  decision: 'STILL_AMBIGUOUS', safeRetry: 'FORBIDDEN',
} as const)
const INTEGRITY_FAILURE = Object.freeze({
  decision: 'DATA_INTEGRITY_FAILURE', safeRetry: 'FORBIDDEN',
} as const)

export function classifyInitializePending(
  command: Readonly<InitializePendingCommand>,
  evidence: Readonly<GalleryAdminPreviewReadEvidence>,
): GalleryAdminPreviewReconciliationResult {
  return failClosed(() => classifyInitializePendingUnsafe(command, evidence))
}

function classifyInitializePendingUnsafe(
  command: Readonly<InitializePendingCommand>,
  evidence: Readonly<GalleryAdminPreviewReadEvidence>,
): GalleryAdminPreviewReconciliationResult {
  if (!validBase(command, ['photoId', 'createdAt', 'updatedAt'])
    || !timestamp(command.createdAt) || !timestamp(command.updatedAt)
    || command.updatedAt < command.createdAt) return INTEGRITY_FAILURE
  const read = parseEvidence(evidence, command.photoId)
  if (read.kind !== 'VALID') return read.result
  if (read.value.kind === 'NOT_FOUND_OR_NOT_ELIGIBLE' || read.value.current === null) return AMBIGUOUS
  const { preview, revision, history } = read.value.current
  if (preview.status === 'PENDING' && preview.version === 1 && revision === 0
    && preview.createdAt === command.createdAt && preview.updatedAt === command.updatedAt
    && history === null) return COMMITTED
  return NOT_COMMITTED
}

export function classifyClaimProcessing(
  command: Readonly<ClaimProcessingCommand>,
  evidence: Readonly<GalleryAdminPreviewReadEvidence>,
): GalleryAdminPreviewReconciliationResult {
  return failClosed(() => classifyClaimProcessingUnsafe(command, evidence))
}

function classifyClaimProcessingUnsafe(
  command: Readonly<ClaimProcessingCommand>,
  evidence: Readonly<GalleryAdminPreviewReadEvidence>,
): GalleryAdminPreviewReconciliationResult {
  if (!validAttemptCommand(command, command.expectedCreatedAt, command.updatedAt)) return INTEGRITY_FAILURE
  const read = parseEvidence(evidence, command.photoId)
  if (read.kind !== 'VALID') return read.result
  if (read.value.kind === 'NOT_FOUND_OR_NOT_ELIGIBLE' || read.value.current === null) return AMBIGUOUS
  const state = read.value.current
  if (state.preview.attemptId === null) {
    return state.preview.status === 'RETIRED' ? NOT_COMMITTED : AMBIGUOUS
  }
  if (!sameAttempt(command, state.preview)) return NOT_COMMITTED
  if (state.preview.createdAt !== command.expectedCreatedAt) return INTEGRITY_FAILURE
  if (state.history?.createdAt !== command.updatedAt) return AMBIGUOUS
  if (state.preview.status === 'PROCESSING') return COMMITTED
  return ['READY', 'FAILED', 'RETIRED'].includes(state.preview.status) ? COMMITTED : NOT_COMMITTED
}

export function classifyCompleteReady(
  command: Readonly<CompleteReadyCommand>,
  evidence: Readonly<GalleryAdminPreviewReadEvidence>,
): GalleryAdminPreviewReconciliationResult {
  return failClosed(() => classifyCompleteReadyUnsafe(command, evidence))
}

function classifyCompleteReadyUnsafe(
  command: Readonly<CompleteReadyCommand>,
  evidence: Readonly<GalleryAdminPreviewReadEvidence>,
): GalleryAdminPreviewReconciliationResult {
  if (!validReadyCommand(command)) return INTEGRITY_FAILURE
  const read = parseEvidence(evidence, command.photoId)
  if (read.kind !== 'VALID') return read.result
  if (read.value.kind === 'NOT_FOUND_OR_NOT_ELIGIBLE' || read.value.current === null) return AMBIGUOUS
  const state = read.value.current
  if (state.preview.attemptId === null) return AMBIGUOUS
  if (!sameAttempt(command, state.preview)) return NOT_COMMITTED
  if (state.preview.createdAt !== command.expectedCreatedAt
    || state.history?.createdAt !== command.attemptCreatedAt) return INTEGRITY_FAILURE
  if (state.preview.status === 'PROCESSING') return AMBIGUOUS
  if (state.preview.status === 'READY') return exactReady(command, state) ? COMMITTED : NOT_COMMITTED
  if (state.preview.status === 'RETIRED') return retiredReady(command, state) ? AMBIGUOUS : NOT_COMMITTED
  return NOT_COMMITTED
}

export function classifyCompleteFailed(
  command: Readonly<CompleteFailedCommand>,
  evidence: Readonly<GalleryAdminPreviewReadEvidence>,
): GalleryAdminPreviewReconciliationResult {
  return failClosed(() => classifyCompleteFailedUnsafe(command, evidence))
}

function classifyCompleteFailedUnsafe(
  command: Readonly<CompleteFailedCommand>,
  evidence: Readonly<GalleryAdminPreviewReadEvidence>,
): GalleryAdminPreviewReconciliationResult {
  if (!validFailedCommand(command)) return INTEGRITY_FAILURE
  const read = parseEvidence(evidence, command.photoId)
  if (read.kind !== 'VALID') return read.result
  if (read.value.kind === 'NOT_FOUND_OR_NOT_ELIGIBLE' || read.value.current === null) return AMBIGUOUS
  const state = read.value.current
  if (state.preview.attemptId === null) return AMBIGUOUS
  if (!sameAttempt(command, state.preview)) return NOT_COMMITTED
  if (state.preview.createdAt !== command.expectedCreatedAt
    || state.history?.createdAt !== command.attemptCreatedAt) return INTEGRITY_FAILURE
  if (state.preview.status === 'PROCESSING') return AMBIGUOUS
  if (state.preview.status === 'FAILED') {
    return state.preview.errorCode === command.errorCode
      && state.preview.updatedAt === command.updatedAt ? COMMITTED : NOT_COMMITTED
  }
  if (state.preview.status === 'RETIRED') {
    return state.revision === 3 && state.preview.errorCode === command.errorCode
      && state.history?.putOutcome === 'UNKNOWN' ? AMBIGUOUS : NOT_COMMITTED
  }
  return NOT_COMMITTED
}

export function classifyRetirePreview(
  command: Readonly<RetirePreviewCommand>,
  evidence: Readonly<GalleryAdminPreviewReadEvidence>,
): GalleryAdminPreviewReconciliationResult {
  return failClosed(() => classifyRetirePreviewUnsafe(command, evidence))
}

function classifyRetirePreviewUnsafe(
  command: Readonly<RetirePreviewCommand>,
  evidence: Readonly<GalleryAdminPreviewReadEvidence>,
): GalleryAdminPreviewReconciliationResult {
  if (!validBase(command, ['photoId', 'expected', 'updatedAt']) || !timestamp(command.updatedAt)
    || !validCurrentState(command.expected, command.photoId)
    || command.expected.preview.status === 'RETIRED'
    || command.updatedAt < command.expected.preview.updatedAt) return INTEGRITY_FAILURE
  const read = parseEvidence(evidence, command.photoId)
  if (read.kind !== 'VALID') return read.result
  if (read.value.kind === 'NOT_FOUND_OR_NOT_ELIGIBLE' || read.value.current === null) return AMBIGUOUS
  const actual = read.value.current
  if (actual.preview.status !== 'RETIRED') {
    return sameCurrentSnapshot(actual, command.expected) ? AMBIGUOUS : NOT_COMMITTED
  }
  return exactRetirement(command, actual) ? COMMITTED : NOT_COMMITTED
}

type ParsedEvidence =
  | { readonly kind: 'VALID'; readonly value: GetCurrentPreviewStateResult }
  | { readonly kind: 'INVALID'; readonly result: GalleryAdminPreviewReconciliationResult }

function parseEvidence(
  evidence: Readonly<GalleryAdminPreviewReadEvidence>,
  photoId: string,
): ParsedEvidence {
  if (!exactDataRecord(evidence, ['kind'], ['result'])) {
    return { kind: 'INVALID', result: INTEGRITY_FAILURE }
  }
  if (evidence.kind === 'READ_UNAVAILABLE') {
    return Object.prototype.hasOwnProperty.call(evidence, 'result')
      ? { kind: 'INVALID', result: INTEGRITY_FAILURE }
      : { kind: 'INVALID', result: AMBIGUOUS }
  }
  if (evidence.kind === 'DATA_INTEGRITY_FAILURE') {
    return Object.prototype.hasOwnProperty.call(evidence, 'result')
      ? { kind: 'INVALID', result: INTEGRITY_FAILURE }
      : { kind: 'INVALID', result: INTEGRITY_FAILURE }
  }
  if (evidence.kind !== 'READ_RESULT'
    || !Object.prototype.hasOwnProperty.call(evidence, 'result')
    || !exactDataRecord(evidence.result, ['kind'], ['photoStatus', 'current'])) {
    return { kind: 'INVALID', result: INTEGRITY_FAILURE }
  }
  const result = evidence.result
  if (result.kind === 'NOT_FOUND_OR_NOT_ELIGIBLE') {
    return Object.keys(result).length === 1
      ? { kind: 'VALID', value: result }
      : { kind: 'INVALID', result: INTEGRITY_FAILURE }
  }
  if (result.kind !== 'FOUND' || ![
    'uploading', 'pending', 'processing', 'approved', 'rejected', 'hidden',
    'processing_failed', 'deleting', 'deleted',
    ].includes(result.photoStatus)
    || !Object.prototype.hasOwnProperty.call(result, 'photoStatus')
    || !Object.prototype.hasOwnProperty.call(result, 'current')) {
    return { kind: 'INVALID', result: INTEGRITY_FAILURE }
  }
  if (result.current !== null && !validCurrentState(result.current, photoId)) {
    return { kind: 'INVALID', result: INTEGRITY_FAILURE }
  }
  return { kind: 'VALID', value: result }
}

function validCurrentState(value: unknown, photoId: string): value is GalleryAdminPreviewCurrentState {
  if (!exactDataRecord(value, ['revision', 'preview', 'history'])
    || !Number.isSafeInteger(value.revision) || (value.revision as number) < 0
    || !exactDataRecord(value.preview, [
      'photoId', 'photoStatus', 'status', 'version', 'attemptId', 'objectKey', 'mimeType',
      'byteLength', 'width', 'height', 'sourceSha256', 'claimedSourceSha256', 'errorCode',
      'createdAt', 'updatedAt', 'completedAt',
    ])) return false
  let preview: GalleryAdminPreviewMetadataRow
  try {
    preview = parseGalleryAdminPreviewMetadataRow({ ...value.preview, photoStatus: 'pending' })
  } catch {
    return false
  }
  if (preview.photoId !== photoId) return false
  const history = value.history
  if (preview.attemptId === null) {
    if (history !== null || preview.version !== 1) return false
    if (preview.status === 'PENDING') return value.revision === 0
    return preview.status === 'RETIRED' && value.revision === 1
      && noOutput(preview) && preview.errorCode === null
  }
  if (!validHistory(history) || history.photoId !== preview.photoId
    || history.version !== preview.version || history.attemptId !== preview.attemptId
    || history.exactObjectKey !== preview.objectKey || history.attemptStatus !== preview.status
    || history.sourceSha256 !== preview.sourceSha256
    || history.claimedSourceSha256 !== preview.claimedSourceSha256
    || history.updatedAt !== preview.updatedAt || history.completedAt !== preview.completedAt) return false
  return reachable(preview, value.revision as number, history)
}

function validHistory(value: unknown): value is GalleryAdminPreviewAttemptHistory {
  if (!exactDataRecord(value, [
    'photoId', 'version', 'attemptId', 'exactObjectKey', 'attemptStatus', 'sourceSha256',
    'claimedSourceSha256', 'putOutcome', 'createdAt', 'updatedAt', 'completedAt',
  ]) || !isCanonicalGalleryPhotoId(value.photoId)
    || !Number.isSafeInteger(value.version) || (value.version as number) < 2
    || !isCanonicalGalleryAdminPreviewAttemptId(value.attemptId)
    || value.exactObjectKey !== buildGalleryAdminPreviewObjectKey(
      value.photoId, value.version as number, value.attemptId,
    ) || !['PROCESSING', 'READY', 'FAILED', 'RETIRED'].includes(value.attemptStatus as string)
    || typeof value.claimedSourceSha256 !== 'string'
    || !/^[0-9a-f]{64}$/u.test(value.claimedSourceSha256)
    || !['UNKNOWN', 'STORED', 'FAILED', 'AMBIGUOUS'].includes(value.putOutcome as string)
    || !timestamp(value.createdAt) || !timestamp(value.updatedAt)
    || (value.completedAt !== null && !timestamp(value.completedAt))) return false
  return (value.updatedAt as string) >= (value.createdAt as string)
    && (value.completedAt === null || ((value.completedAt as string) >= (value.createdAt as string)
      && (value.completedAt as string) <= (value.updatedAt as string)))
}

function reachable(
  preview: GalleryAdminPreviewMetadataRow,
  revision: number,
  history: GalleryAdminPreviewAttemptHistory,
): boolean {
  if (preview.status === 'PROCESSING') {
    return preview.version === 2 && revision === 1 && history.putOutcome === 'UNKNOWN'
      && history.sourceSha256 === null && history.completedAt === null
      && history.createdAt === history.updatedAt
  }
  if (preview.status === 'READY') {
    return preview.version === 2 && revision === 2 && history.putOutcome === 'STORED'
      && isGalleryAdminPreviewReady({ ...preview, photoStatus: 'pending' })
  }
  if (preview.status === 'FAILED') {
    return preview.version === 2 && revision === 2 && history.putOutcome === 'UNKNOWN'
      && history.sourceSha256 === null && history.completedAt === null
  }
  if (preview.status !== 'RETIRED' || preview.version !== 2) return false
  if (revision === 2) return noOutput(preview) && preview.errorCode === null
    && history.putOutcome === 'UNKNOWN' && history.sourceSha256 === null && history.completedAt === null
  if (revision !== 3) return false
  if (isGalleryAdminPreviewReady({ ...preview, photoStatus: 'pending', status: 'READY' })) {
    return history.putOutcome === 'STORED'
  }
  return noOutput(preview) && preview.errorCode !== null && history.putOutcome === 'UNKNOWN'
    && history.sourceSha256 === null && history.completedAt === null
}

function validBase(
  value: CommandBase,
  requiredKeys: readonly string[],
): boolean {
  return exactDataRecord(value, requiredKeys, ['executorReport'])
    && isCanonicalGalleryPhotoId(value.photoId)
    && (value.executorReport === undefined || [
      'NONE', 'PRE_DISPATCH_REPORTED', 'ROLLBACK_REPORTED',
      'COMMIT_THEN_THROW_REPORTED', 'CAS_ZERO_ROW_REPORTED',
    ].includes(value.executorReport))
}

function validAttemptCommand(
  command: ClaimProcessingCommand | CompleteReadyCommand | CompleteFailedCommand,
  createdAt: string,
  updatedAt: string,
): boolean {
  const requiredKeys = 'sourceSha256' in command
    ? ['photoId', 'expectedCreatedAt', 'attemptCreatedAt', 'attemptId', 'exactObjectKey',
        'sourceSha256', 'mimeType', 'byteLength', 'width', 'height', 'completedAt', 'updatedAt']
    : 'errorCode' in command
      ? ['photoId', 'expectedCreatedAt', 'attemptCreatedAt', 'attemptId', 'exactObjectKey',
          'errorCode', 'updatedAt']
      : ['photoId', 'expectedCreatedAt', 'attemptId', 'exactObjectKey',
          'claimedSourceSha256', 'updatedAt']
  return validBase(command, requiredKeys) && timestamp(createdAt) && timestamp(updatedAt)
    && updatedAt >= createdAt && isCanonicalGalleryAdminPreviewAttemptId(command.attemptId)
    && command.exactObjectKey === buildGalleryAdminPreviewObjectKey(command.photoId, 2, command.attemptId)
    && (!('claimedSourceSha256' in command)
      || /^[0-9a-f]{64}$/u.test(command.claimedSourceSha256))
}

function validReadyCommand(command: CompleteReadyCommand): boolean {
  if (!validAttemptCommand(command, command.expectedCreatedAt, command.updatedAt)
    || !timestamp(command.attemptCreatedAt) || !timestamp(command.completedAt)
    || !/^[0-9a-f]{64}$/u.test(command.sourceSha256)) return false
  try {
    return isGalleryAdminPreviewReady(parseGalleryAdminPreviewMetadataRow({
      photoId: command.photoId, photoStatus: 'pending', status: 'READY', version: 2,
      attemptId: command.attemptId, objectKey: command.exactObjectKey,
      mimeType: command.mimeType, byteLength: command.byteLength, width: command.width,
      height: command.height, sourceSha256: command.sourceSha256,
      claimedSourceSha256: command.sourceSha256, errorCode: null,
      createdAt: command.expectedCreatedAt, updatedAt: command.updatedAt,
      completedAt: command.completedAt,
    }))
  } catch {
    return false
  }
}

function validFailedCommand(command: CompleteFailedCommand): boolean {
  return validAttemptCommand(command, command.expectedCreatedAt, command.updatedAt)
    && timestamp(command.attemptCreatedAt) && /^[A-Z][A-Z0-9_]{0,63}$/u.test(command.errorCode)
}

function sameAttempt(
  command: ClaimProcessingCommand | CompleteReadyCommand | CompleteFailedCommand,
  preview: GalleryAdminPreviewMetadataRow,
): boolean {
  return preview.photoId === command.photoId && preview.version === 2
    && preview.attemptId === command.attemptId && preview.objectKey === command.exactObjectKey
    && (!('claimedSourceSha256' in command)
      || preview.claimedSourceSha256 === command.claimedSourceSha256)
}

function exactReady(command: CompleteReadyCommand, state: GalleryAdminPreviewCurrentState): boolean {
  const preview = state.preview
  return state.revision === 2 && preview.sourceSha256 === command.sourceSha256
    && preview.mimeType === command.mimeType && preview.byteLength === command.byteLength
    && preview.width === command.width && preview.height === command.height
    && preview.completedAt === command.completedAt && preview.updatedAt === command.updatedAt
    && state.history?.putOutcome === 'STORED'
}

function retiredReady(command: CompleteReadyCommand, state: GalleryAdminPreviewCurrentState): boolean {
  const preview = state.preview
  return state.revision === 3 && preview.sourceSha256 === command.sourceSha256
    && preview.mimeType === command.mimeType && preview.byteLength === command.byteLength
    && preview.width === command.width && preview.height === command.height
    && preview.completedAt === command.completedAt && state.history?.putOutcome === 'STORED'
}

function exactRetirement(command: RetirePreviewCommand, actual: GalleryAdminPreviewCurrentState): boolean {
  const expected = command.expected
  if (actual.revision !== expected.revision + 1 || actual.preview.updatedAt !== command.updatedAt
    || actual.preview.status !== 'RETIRED') return false
  const preservedActual = { ...actual.preview, status: expected.preview.status,
    updatedAt: expected.preview.updatedAt }
  if (!sameRecord(preservedActual, expected.preview)) return false
  if (expected.history === null) return actual.history === null
  return actual.history !== null && actual.history.attemptStatus === 'RETIRED'
    && actual.history.updatedAt === command.updatedAt
    && sameRecord({ ...actual.history, attemptStatus: expected.history.attemptStatus,
      updatedAt: expected.history.updatedAt }, expected.history)
}

function sameCurrentSnapshot(
  actual: GalleryAdminPreviewCurrentState,
  expected: GalleryAdminPreviewCurrentState,
): boolean {
  return actual.revision === expected.revision && sameRecord(actual.preview, expected.preview)
    && sameRecord(actual.history, expected.history)
}

function sameRecord(left: unknown, right: unknown): boolean {
  if (left === null || right === null) return left === right
  if (!plainRecord(left) || !plainRecord(right)) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && left[key] === right[key])
}

function noOutput(preview: GalleryAdminPreviewMetadataRow): boolean {
  return preview.sourceSha256 === null && preview.mimeType === null && preview.byteLength === null
    && preview.width === null && preview.height === null && preview.completedAt === null
}

function timestamp(value: unknown): value is string {
  if (typeof value !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return false
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function exactDataRecord(
  value: unknown,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = [],
): value is Record<string, unknown> {
  if (!plainRecord(value)) return false
  const allowed = new Set([...requiredKeys, ...optionalKeys])
  const keys = Reflect.ownKeys(value)
  if (keys.some((key) => typeof key !== 'string' || !allowed.has(key))) return false
  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) return false
  }
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor === undefined || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return false
  }
  return true
}

function failClosed(
  classify: () => GalleryAdminPreviewReconciliationResult,
): GalleryAdminPreviewReconciliationResult {
  try {
    return classify()
  } catch {
    return INTEGRITY_FAILURE
  }
}
