import { isValidGalleryTakenDate } from './policy.ts'
import type { GalleryAllowedMimeType, GalleryPhotoMetadata } from './types.ts'

export const GALLERY_BUSINESS_IDEMPOTENCY_PROTOCOL_VERSION = '1' as const
export const GALLERY_BUSINESS_IDEMPOTENCY_OPERATIONS = [
  'create-draft',
  'upload-photo',
  'finalize-submission',
] as const

export type GalleryBusinessIdempotencyOperation =
  (typeof GALLERY_BUSINESS_IDEMPOTENCY_OPERATIONS)[number]

const REQUEST_HASH_DOMAIN = 'gallery-business-request:v1'
const KEY_DIGEST_DOMAIN = 'gallery-business-idempotency-key:v1'
const UPLOAD_TOKEN_DOMAIN = 'gallery-upload-token-derive:v1'
const CREATE_SCOPE = 'fan-create-v1'
const SECRET_MIN_LENGTH = 32
const SECRET_MAX_LENGTH = 256
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{16,128}$/u
const SUBMISSION_ID = /^submission_[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const PHOTO_ID = /^photo_[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const LOWER_HEX_256 = /^[0-9a-f]{64}$/u
const KEY_VERSION = /^[A-Za-z0-9_.:-]{1,32}$/u
const MIME_TYPES: readonly GalleryAllowedMimeType[] = ['image/jpeg', 'image/png', 'image/webp']

type CanonicalValue = string | number | boolean | null | undefined
type CanonicalBytes = Uint8Array<ArrayBuffer>

interface CanonicalField {
  readonly name: string
  readonly present: boolean
  readonly value?: CanonicalValue
}

export interface GalleryCreateDraftHashInput {
  readonly expectedPhotoCount: number
  readonly uploaderNickname?: string | null
  // The HTTP/business boundary must validate and normalize these defaults
  // before hashing. This module deliberately does not invent rules that the
  // current GalleryService does not yet implement.
  readonly batchDefaults?: Readonly<Partial<GalleryPhotoMetadata>> | null
}

export interface GalleryUploadHashInput {
  readonly submissionId: string
  readonly originalSha256: string
  readonly detectedMimeType: GalleryAllowedMimeType
  readonly byteLength: number
  readonly width: number
  readonly height: number
  readonly orientation: number
  readonly isAnimated: false
  readonly metadata: Readonly<GalleryPhotoMetadata>
}

export interface GalleryFinalizeHashInput {
  readonly submissionId: string
  readonly photoIds: readonly string[]
}

export interface GalleryScopedIdempotencyKeyInput {
  readonly operation: GalleryBusinessIdempotencyOperation
  readonly submissionId?: string
  readonly idempotencyKey: string
  readonly secret: string
}

export interface GalleryUploadTokenDerivationInput {
  readonly keyVersion: string
  readonly secret: string
  readonly idempotencyKeyDigest: string
  readonly requestHash: string
  readonly expiresAtEpochSeconds: number
  readonly nowEpochSeconds: number
}

export type GalleryReplayDecision = 'REPLAY' | 'CONFLICT' | 'EXPIRED'

export interface GalleryReplayDecisionInput {
  readonly storedRequestHash: string
  readonly requestHash: string
  readonly expiresAtEpochSeconds: number
  readonly nowEpochSeconds: number
}

export async function hashGalleryCreateDraftRequest(
  input: Readonly<GalleryCreateDraftHashInput>,
): Promise<string> {
  assertExactKeys(input, ['expectedPhotoCount', 'uploaderNickname', 'batchDefaults'], true)
  if (!Number.isSafeInteger(input.expectedPhotoCount)
    || input.expectedPhotoCount < 1
    || input.expectedPhotoCount > 10) fail()
  assertOptionalText(input, 'uploaderNickname', 60)
  // Match GalleryService's existing draft normalization; no new metadata
  // normalization rules are introduced here.
  const normalizedUploaderNickname = input.uploaderNickname?.trim() || null

  const defaultsPresent = Object.hasOwn(input, 'batchDefaults')
  if (defaultsPresent && input.batchDefaults !== null && input.batchDefaults !== undefined) {
    assertRecord(input.batchDefaults)
    assertExactKeys(input.batchDefaults, ['takenDate', 'photographerName', 'stadium', 'description'], true)
    assertOptionalText(input.batchDefaults, 'takenDate', 10)
    assertOptionalText(input.batchDefaults, 'photographerName', 100)
    assertOptionalText(input.batchDefaults, 'stadium', 120)
    assertOptionalText(input.batchDefaults, 'description', 1_000)
  }

  const defaults = input.batchDefaults
  return hashFields([
    field('protocolVersion', GALLERY_BUSINESS_IDEMPOTENCY_PROTOCOL_VERSION),
    field('operation', 'create-draft'),
    field('source', 'fan'),
    field('expectedPhotoCount', input.expectedPhotoCount),
    field('uploaderNickname', normalizedUploaderNickname),
    {
      name: 'batchDefaults',
      present: defaultsPresent,
      value: defaultsPresent
        ? defaults === null || defaults === undefined ? defaults : 'present'
        : undefined,
    },
    nestedPropertyField(defaults, 'takenDate'),
    nestedPropertyField(defaults, 'photographerName'),
    nestedPropertyField(defaults, 'stadium'),
    nestedPropertyField(defaults, 'description'),
  ])
}

export async function hashGalleryUploadRequest(
  input: Readonly<GalleryUploadHashInput>,
): Promise<string> {
  assertExactKeys(input, [
    'submissionId', 'originalSha256', 'detectedMimeType', 'byteLength', 'width',
    'height', 'orientation', 'isAnimated', 'metadata',
  ])
  assertSubmissionId(input.submissionId)
  if (!LOWER_HEX_256.test(input.originalSha256)
    || !MIME_TYPES.includes(input.detectedMimeType)
    || !Number.isSafeInteger(input.byteLength) || input.byteLength < 1 || input.byteLength > 10_485_760
    || !Number.isSafeInteger(input.width) || input.width < 1 || input.width > 12_000
    || !Number.isSafeInteger(input.height) || input.height < 1 || input.height > 12_000
    || input.width * input.height > 40_000_000
    || !Number.isSafeInteger(input.orientation) || input.orientation < 1 || input.orientation > 8
    || input.isAnimated !== false) fail()
  assertNormalizedMetadata(input.metadata)

  return hashFields([
    field('protocolVersion', GALLERY_BUSINESS_IDEMPOTENCY_PROTOCOL_VERSION),
    field('operation', 'upload-photo'),
    field('submissionId', input.submissionId),
    field('originalSha256', input.originalSha256),
    field('detectedMimeType', input.detectedMimeType),
    field('byteLength', input.byteLength),
    field('width', input.width),
    field('height', input.height),
    field('orientation', input.orientation),
    field('isAnimated', input.isAnimated),
    field('takenDate', input.metadata.takenDate),
    field('photographerName', input.metadata.photographerName),
    field('stadium', input.metadata.stadium),
    field('description', input.metadata.description),
  ])
}

export async function hashGalleryFinalizeRequest(
  input: Readonly<GalleryFinalizeHashInput>,
): Promise<string> {
  assertExactKeys(input, ['submissionId', 'photoIds'])
  assertSubmissionId(input.submissionId)
  if (!Array.isArray(input.photoIds) || input.photoIds.length < 1 || input.photoIds.length > 10) fail()
  for (const photoId of input.photoIds) {
    if (typeof photoId !== 'string' || !PHOTO_ID.test(photoId)) fail()
  }
  const photoIds = [...input.photoIds].sort()
  if (new Set(photoIds).size !== photoIds.length) fail()
  return hashFields([
    field('protocolVersion', GALLERY_BUSINESS_IDEMPOTENCY_PROTOCOL_VERSION),
    field('operation', 'finalize-submission'),
    field('submissionId', input.submissionId),
    field('photoCount', photoIds.length),
    ...photoIds.map((photoId, index) => field(`photoId:${index}`, photoId)),
  ])
}

export async function digestGalleryScopedIdempotencyKey(
  input: Readonly<GalleryScopedIdempotencyKeyInput>,
): Promise<string> {
  assertExactKeys(input, ['operation', 'submissionId', 'idempotencyKey', 'secret'], true)
  assertOperation(input.operation)
  assertIdempotencyKey(input.idempotencyKey)
  assertSecret(input.secret)
  const scope = input.operation === 'create-draft'
    ? CREATE_SCOPE
    : submissionScope(input.submissionId)
  if (input.operation === 'create-draft' && Object.hasOwn(input, 'submissionId')) fail()
  return hmacHex(input.secret, encodeFields([
    field('domain', KEY_DIGEST_DOMAIN),
    field('protocolVersion', GALLERY_BUSINESS_IDEMPOTENCY_PROTOCOL_VERSION),
    field('operation', input.operation),
    field('scope', scope),
    field('idempotencyKey', input.idempotencyKey),
  ]))
}

export async function deriveGalleryUploadToken(
  input: Readonly<GalleryUploadTokenDerivationInput>,
): Promise<string> {
  assertExactKeys(input, [
    'keyVersion', 'secret', 'idempotencyKeyDigest', 'requestHash',
    'expiresAtEpochSeconds', 'nowEpochSeconds',
  ])
  assertSecret(input.secret)
  if (!KEY_VERSION.test(input.keyVersion)
    || !LOWER_HEX_256.test(input.idempotencyKeyDigest)
    || !LOWER_HEX_256.test(input.requestHash)) fail()
  assertEpoch(input.expiresAtEpochSeconds)
  assertEpoch(input.nowEpochSeconds)
  if (input.nowEpochSeconds >= input.expiresAtEpochSeconds) fail()

  const signature = await hmac(input.secret, encodeFields([
    field('domain', UPLOAD_TOKEN_DOMAIN),
    field('protocolVersion', GALLERY_BUSINESS_IDEMPOTENCY_PROTOCOL_VERSION),
    field('operationScope', CREATE_SCOPE),
    field('keyVersion', input.keyVersion),
    field('idempotencyKeyDigest', input.idempotencyKeyDigest),
    field('requestHash', input.requestHash),
    field('expiresAtEpochSeconds', input.expiresAtEpochSeconds),
  ]))
  return toBase64Url(signature)
}

export function decideGalleryBusinessReplay(
  input: Readonly<GalleryReplayDecisionInput>,
): GalleryReplayDecision {
  assertExactKeys(input, ['storedRequestHash', 'requestHash', 'expiresAtEpochSeconds', 'nowEpochSeconds'])
  if (!LOWER_HEX_256.test(input.storedRequestHash) || !LOWER_HEX_256.test(input.requestHash)) fail()
  assertEpoch(input.expiresAtEpochSeconds)
  assertEpoch(input.nowEpochSeconds)
  if (input.storedRequestHash !== input.requestHash) return 'CONFLICT'
  return input.nowEpochSeconds >= input.expiresAtEpochSeconds ? 'EXPIRED' : 'REPLAY'
}

async function hashFields(fields: readonly CanonicalField[]): Promise<string> {
  const domainFields = [field('domain', REQUEST_HASH_DOMAIN), ...fields]
  return sha256Hex(encodeFields(domainFields))
}

function encodeFields(fields: readonly CanonicalField[]): CanonicalBytes {
  const seen = new Set<string>()
  const frames: CanonicalBytes[] = []
  for (const item of fields) {
    if (!/^[A-Za-z0-9_.:-]{1,64}$/u.test(item.name) || seen.has(item.name)) fail()
    seen.add(item.name)
    const name = utf8(item.name)
    const [tag, payload] = encodeValue(item)
    frames.push(frame(name), frame(utf8(tag)), frame(payload))
  }
  return concatenate(frames)
}

function encodeValue(item: CanonicalField): readonly [string, CanonicalBytes] {
  if (!item.present) return ['missing', new Uint8Array()]
  if (item.value === undefined) return ['undefined', new Uint8Array()]
  if (item.value === null) return ['null', new Uint8Array()]
  if (typeof item.value === 'string') {
    assertWellFormedUtf16(item.value)
    return ['string', utf8(item.value)]
  }
  if (typeof item.value === 'boolean') return ['boolean', utf8(item.value ? 'true' : 'false')]
  if (typeof item.value === 'number' && Number.isSafeInteger(item.value)) {
    return ['integer', utf8(String(item.value))]
  }
  fail()
}

function frame(payload: CanonicalBytes): CanonicalBytes {
  const prefix = utf8(`${payload.byteLength}:`)
  return concatenate([prefix, payload])
}

function field(name: string, value: CanonicalValue): CanonicalField {
  return { name, present: true, value }
}

function nestedPropertyField(
  value: Readonly<Partial<GalleryPhotoMetadata>> | null | undefined,
  key: keyof GalleryPhotoMetadata,
): CanonicalField {
  if (value === null || value === undefined) return { name: `batchDefaults.${key}`, present: false }
  return {
    name: `batchDefaults.${key}`,
    present: Object.hasOwn(value, key),
    value: value[key],
  }
}

function assertNormalizedMetadata(value: Readonly<GalleryPhotoMetadata>): void {
  assertRecord(value)
  assertExactKeys(value, ['takenDate', 'photographerName', 'stadium', 'description'])
  if (typeof value.takenDate !== 'string' || !isValidGalleryTakenDate(value.takenDate)
    || typeof value.photographerName !== 'string' || value.photographerName.length < 1
    || value.photographerName.length > 100
    || value.photographerName !== value.photographerName.trim()
    || !validNullableText(value.stadium, 120)
    || !validNullableText(value.description, 1_000)) fail()
}

function validNullableText(value: unknown, maximum: number): boolean {
  return value === null || (typeof value === 'string'
    && value.length >= 1 && value.length <= maximum && value === value.trim())
}

function assertOptionalText(value: object, key: string, maximum: number): void {
  if (!Object.hasOwn(value, key)) return
  const item = (value as Record<string, unknown>)[key]
  if (item !== undefined && item !== null
    && (typeof item !== 'string' || item.length > maximum)) fail()
}

function assertRecord(value: unknown): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail()
}

function assertExactKeys(value: object, allowed: readonly string[], optional = false): void {
  assertRecord(value)
  const actual = Object.keys(value)
  if (actual.some((key) => !allowed.includes(key))) fail()
  if (!optional && (actual.length !== allowed.length || allowed.some((key) => !Object.hasOwn(value, key)))) fail()
}

function assertOperation(value: unknown): asserts value is GalleryBusinessIdempotencyOperation {
  if (typeof value !== 'string'
    || !(GALLERY_BUSINESS_IDEMPOTENCY_OPERATIONS as readonly string[]).includes(value)) fail()
}

function assertSubmissionId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !SUBMISSION_ID.test(value)) fail()
}

function assertIdempotencyKey(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !IDEMPOTENCY_KEY.test(value)) fail()
}

function assertSecret(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length < SECRET_MIN_LENGTH || value.length > SECRET_MAX_LENGTH
    || !/^[\x21-\x7e]+$/u.test(value)) fail()
}

function assertEpoch(value: unknown): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || Object.is(value, -0)) fail()
}

// ES2023 does not guarantee String.prototype.isWellFormed(). Scan UTF-16 code
// units directly so TextEncoder can never silently replace an isolated
// surrogate with U+FFFD and collapse distinct business strings to one hash.
function assertWellFormedUtf16(value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index)
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      if (index + 1 >= value.length) fail()
      const next = value.charCodeAt(index + 1)
      if (next < 0xdc00 || next > 0xdfff) fail()
      index += 1
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      fail()
    }
  }
}

function submissionScope(value: unknown): string {
  assertSubmissionId(value)
  return `submission:${value}`
}

async function sha256Hex(value: CanonicalBytes): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', value)
  return toHex(new Uint8Array(digest))
}

async function hmacHex(secret: string, value: CanonicalBytes): Promise<string> {
  return toHex(await hmac(secret, value))
}

async function hmac(secret: string, value: CanonicalBytes): Promise<CanonicalBytes> {
  const key = await crypto.subtle.importKey(
    'raw', utf8(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, value))
}

function utf8(value: string): CanonicalBytes {
  return new TextEncoder().encode(value)
}

function concatenate(values: readonly CanonicalBytes[]): CanonicalBytes {
  const output = new Uint8Array(values.reduce((total, value) => total + value.byteLength, 0))
  let offset = 0
  for (const value of values) {
    output.set(value, offset)
    offset += value.byteLength
  }
  return output
}

function toHex(value: CanonicalBytes): string {
  return Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function toBase64Url(value: CanonicalBytes): string {
  const binary = String.fromCharCode(...value)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

function fail(): never {
  throw new TypeError('Gallery business idempotency input is invalid.')
}
