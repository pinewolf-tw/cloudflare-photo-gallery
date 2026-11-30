export const GALLERY_IMAGE_PROTOCOL_VERSION = '1' as const
export const GALLERY_IMAGE_PROCESS_PATH = '/internal/gallery-image/process/v1' as const
export const GALLERY_IMAGE_VALIDATE_PATH = '/internal/gallery-image/validate/v1' as const

export const GALLERY_IMAGE_MAX_FILE_BYTES = 10 * 1024 * 1024
export const GALLERY_IMAGE_MULTIPART_OVERHEAD_BYTES = 64 * 1024
export const GALLERY_IMAGE_MAX_REQUEST_BYTES =
  GALLERY_IMAGE_MAX_FILE_BYTES + GALLERY_IMAGE_MULTIPART_OVERHEAD_BYTES

export const GALLERY_IMAGE_VALIDATE_REQUEST_FIELDS = [
  'protocol_version',
  'request_id',
  'declared_mime_type',
  'original_filename',
  'image',
] as const

export const GALLERY_IMAGE_REQUEST_FIELDS = [
  ...GALLERY_IMAGE_VALIDATE_REQUEST_FIELDS,
  'photographer_name',
] as const

export function isValidGalleryPhotographerName(value: unknown): value is string {
  if (typeof value !== 'string' || value !== value.trim() || /\p{Cc}/u.test(value)) return false
  let codePoints = 0
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
    codePoints += 1
    if (codePoints > 100) return false
  }
  return codePoints >= 1
}

export type GalleryImageAllowedMimeType = 'image/jpeg' | 'image/png' | 'image/webp'

export interface GalleryImageWorkerRequest {
  protocolVersion: typeof GALLERY_IMAGE_PROTOCOL_VERSION
  requestId: string
  declaredMimeType: GalleryImageAllowedMimeType
  originalFilename: string
  photographerName: string
  image: ArrayBuffer
}

export type GalleryImageWorkerValidateRequest = Omit<GalleryImageWorkerRequest, 'photographerName'>

export interface GalleryImageWorkerValidationMetadata {
  protocolVersion: typeof GALLERY_IMAGE_PROTOCOL_VERSION
  requestId: string
  source: {
    detectedMimeType: GalleryImageAllowedMimeType
    width: number
    height: number
    orientation: number
    isAnimated: false
    sha256: string
  }
  validation: {
    decoder: 'cloudflare-images'
    probeFormat: 'image/webp'
  }
}

export interface GalleryImageWorkerSuccessMetadata {
  protocolVersion: typeof GALLERY_IMAGE_PROTOCOL_VERSION
  requestId: string
  source: {
    detectedMimeType: GalleryImageAllowedMimeType
    width: number
    height: number
    orientation: number
    sha256: string
  }
  watermarkText: string
  display: { mimeType: 'image/webp'; width: number; height: number }
  thumbnail: { mimeType: 'image/webp'; width: number; height: number }
}

export interface GalleryImageWorkerErrorBody {
  ok: false
  error: {
    code: string
    message: string
  }
}
