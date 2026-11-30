import { readGalleryRequestBody } from './galleryBodyReader.ts'
import { parseGalleryJsonObject } from './galleryJsonParser.ts'

export const GALLERY_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const GALLERY_MULTIPART_OVERHEAD_BYTES = 64 * 1024
export const GALLERY_MULTIPART_BODY_MAX_BYTES = GALLERY_IMAGE_MAX_BYTES + GALLERY_MULTIPART_OVERHEAD_BYTES
export const GALLERY_MULTIPART_METADATA_MAX_BYTES = 8 * 1024

const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])
const BOUNDARY_PATTERN = /^[0-9A-Za-z'()+_,\-./:=? ]{0,69}[0-9A-Za-z'()+_,\-./:=?]$/u

export type GalleryMultipartErrorCode =
  | 'INVALID_MULTIPART_CONTENT_TYPE'
  | 'INVALID_MULTIPART_BODY'
  | 'INVALID_MULTIPART_FIELDS'
  | 'INVALID_METADATA'
  | 'INVALID_IMAGE'
  | 'IMAGE_TOO_LARGE'
  | 'UNSUPPORTED_IMAGE_TYPE'

export class GalleryMultipartError extends Error {
  readonly code: GalleryMultipartErrorCode

  constructor(code: GalleryMultipartErrorCode) {
    super('Gallery multipart request validation failed.')
    this.name = 'GalleryMultipartError'
    this.code = code
  }
}

export interface GalleryMultipartUpload {
  readonly metadata: Record<string, unknown>
  readonly image: File
}

export async function parseGalleryMultipartUpload(request: Request): Promise<GalleryMultipartUpload> {
  const contentType = request.headers.get('content-type')
  if (!isValidMultipartContentType(contentType)) {
    throw new GalleryMultipartError('INVALID_MULTIPART_CONTENT_TYPE')
  }

  const body = await readGalleryRequestBody(request, GALLERY_MULTIPART_BODY_MAX_BYTES)
  let formData: FormData
  try {
    // The original request is never passed to formData(). This reconstructed request
    // contains only the body that has already passed the bounded streaming read.
    formData = await new Request('https://gallery.invalid/internal-multipart', {
      method: 'POST',
      headers: { 'content-type': contentType as string },
      body: body as Uint8Array<ArrayBuffer>,
    }).formData()
  } catch {
    throw new GalleryMultipartError('INVALID_MULTIPART_BODY')
  }

  const entries = [...formData.entries()]
  if (entries.length !== 2
    || entries.some(([name]) => name !== 'metadata' && name !== 'image')
    || formData.getAll('metadata').length !== 1
    || formData.getAll('image').length !== 1) {
    throw new GalleryMultipartError('INVALID_MULTIPART_FIELDS')
  }

  const metadataPart = formData.get('metadata')
  if (typeof metadataPart !== 'string') {
    throw new GalleryMultipartError('INVALID_METADATA')
  }
  const metadataBytes = new TextEncoder().encode(metadataPart)
  if (metadataBytes.byteLength > GALLERY_MULTIPART_METADATA_MAX_BYTES) {
    throw new GalleryMultipartError('INVALID_METADATA')
  }

  let metadata: Record<string, unknown>
  try {
    metadata = await parseGalleryJsonObject(new Request('https://gallery.invalid/internal-metadata', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: metadataBytes,
    }), GALLERY_MULTIPART_METADATA_MAX_BYTES)
  } catch {
    throw new GalleryMultipartError('INVALID_METADATA')
  }

  const imagePart = formData.get('image')
  if (!(imagePart instanceof File) || imagePart.size === 0) {
    throw new GalleryMultipartError('INVALID_IMAGE')
  }
  if (imagePart.size > GALLERY_IMAGE_MAX_BYTES) {
    throw new GalleryMultipartError('IMAGE_TOO_LARGE')
  }
  if (!ALLOWED_IMAGE_TYPES.has(imagePart.type.toLowerCase())) {
    throw new GalleryMultipartError('UNSUPPORTED_IMAGE_TYPE')
  }

  return { metadata, image: imagePart }
}

function isValidMultipartContentType(value: string | null): boolean {
  if (value === null) return false
  const match = /^multipart\/form-data\s*;\s*boundary=(?:"([^"]*)"|([^;\s]+))\s*$/iu.exec(value)
  const boundary = match?.[1] ?? match?.[2]
  return boundary !== undefined
    && boundary.length >= 1
    && boundary.length <= 70
    && BOUNDARY_PATTERN.test(boundary)
}
