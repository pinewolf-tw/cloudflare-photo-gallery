import type { GalleryAllowedMimeType, GalleryPhotoMetadata } from './types.ts'

const PROTOCOL = 'gallery-upload-request:v1'
const SHA256 = /^[0-9a-f]{64}$/u
const MIME_TYPES: readonly GalleryAllowedMimeType[] = ['image/jpeg', 'image/png', 'image/webp']

export interface GalleryUploadRequestFingerprintInput {
  readonly submissionId: string
  readonly contentSha256: string
  readonly detectedMimeType: GalleryAllowedMimeType
  readonly byteSize: number
  readonly width: number
  readonly height: number
  readonly orientation: number
  readonly metadata: GalleryPhotoMetadata
}

export async function fingerprintGalleryUploadRequest(
  input: Readonly<GalleryUploadRequestFingerprintInput>,
): Promise<string> {
  if (typeof input.submissionId !== 'string' || input.submissionId.length === 0
    || !SHA256.test(input.contentSha256)
    || !MIME_TYPES.includes(input.detectedMimeType)
    || !Number.isSafeInteger(input.byteSize) || input.byteSize < 1
    || !Number.isSafeInteger(input.width) || input.width < 1
    || !Number.isSafeInteger(input.height) || input.height < 1
    || !Number.isSafeInteger(input.orientation) || input.orientation < 1 || input.orientation > 8) {
    throw new TypeError('Invalid upload fingerprint input.')
  }
  const canonical = JSON.stringify([
    PROTOCOL, input.submissionId, input.contentSha256, input.detectedMimeType,
    input.byteSize, input.width, input.height, input.orientation,
    input.metadata.takenDate, input.metadata.photographerName,
    input.metadata.stadium, input.metadata.description,
  ])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}
