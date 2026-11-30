export const GALLERY_UPLOAD_TOKEN_MAX_LENGTH = 256
export const GALLERY_IDEMPOTENCY_KEY_MIN_LENGTH = 16
export const GALLERY_IDEMPOTENCY_KEY_MAX_LENGTH = 128

export type GalleryAuthHeaderErrorCode =
  | 'MISSING_UPLOAD_AUTHORIZATION'
  | 'INVALID_UPLOAD_AUTHORIZATION'
  | 'MISSING_IDEMPOTENCY_KEY'
  | 'INVALID_IDEMPOTENCY_KEY'

export class GalleryAuthHeaderError extends Error {
  readonly code: GalleryAuthHeaderErrorCode

  constructor(code: GalleryAuthHeaderErrorCode) {
    super('Gallery request header validation failed.')
    this.name = 'GalleryAuthHeaderError'
    this.code = code
  }
}

export type GalleryHeaderSource = Pick<Headers, 'get'>

export function parseGalleryUploadToken(headers: GalleryHeaderSource): string {
  const authorization = headers.get('authorization')
  if (authorization === null) {
    throw new GalleryAuthHeaderError('MISSING_UPLOAD_AUTHORIZATION')
  }

  // Gallery tokens are generated as unpadded base64url. Requiring one literal
  // ASCII space also rejects alternate schemes and ambiguous whitespace.
  const match = /^GalleryUpload ([A-Za-z0-9_-]+)$/u.exec(authorization)
  const token = match?.[1]
  if (token === undefined || token.length > GALLERY_UPLOAD_TOKEN_MAX_LENGTH) {
    throw new GalleryAuthHeaderError('INVALID_UPLOAD_AUTHORIZATION')
  }
  return token
}

export function parseGalleryIdempotencyKey(headers: GalleryHeaderSource): string {
  const key = headers.get('idempotency-key')
  if (key === null) {
    throw new GalleryAuthHeaderError('MISSING_IDEMPOTENCY_KEY')
  }
  if (key.length < GALLERY_IDEMPOTENCY_KEY_MIN_LENGTH
    || key.length > GALLERY_IDEMPOTENCY_KEY_MAX_LENGTH
    || !/^[A-Za-z0-9_.:-]+$/u.test(key)) {
    throw new GalleryAuthHeaderError('INVALID_IDEMPOTENCY_KEY')
  }
  return key
}
