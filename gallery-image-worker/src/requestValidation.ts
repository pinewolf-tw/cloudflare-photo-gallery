import {
  GALLERY_IMAGE_MAX_FILE_BYTES,
  GALLERY_IMAGE_MAX_REQUEST_BYTES,
  GALLERY_IMAGE_PROTOCOL_VERSION,
  GALLERY_IMAGE_REQUEST_FIELDS,
  GALLERY_IMAGE_VALIDATE_REQUEST_FIELDS,
  isValidGalleryPhotographerName,
  type GalleryImageAllowedMimeType,
  type GalleryImageWorkerRequest,
  type GalleryImageWorkerValidateRequest,
} from './protocol.ts'

const ALLOWED_MIME_TYPES = new Set<GalleryImageAllowedMimeType>([
  'image/jpeg',
  'image/png',
  'image/webp',
])
export class GalleryImageRequestError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'GalleryImageRequestError'
    this.status = status
    this.code = code
  }
}

export async function parseGalleryImageRequest(request: Request): Promise<GalleryImageWorkerRequest> {
  const parsed = await parseGalleryImageMultipart(request, GALLERY_IMAGE_REQUEST_FIELDS)
  const photographerName = parsed.form.get('photographer_name')
  if (!isValidGalleryPhotographerName(photographerName)) {
    fail(400, 'INVALID_PHOTOGRAPHER', 'The photographer name is invalid.')
  }
  return { ...parsed.request, photographerName }
}

export async function parseGalleryImageValidationRequest(
  request: Request,
): Promise<GalleryImageWorkerValidateRequest> {
  return (await parseGalleryImageMultipart(request, GALLERY_IMAGE_VALIDATE_REQUEST_FIELDS)).request
}

async function parseGalleryImageMultipart(
  request: Request,
  expectedFields: readonly string[],
): Promise<{ form: FormData; request: GalleryImageWorkerValidateRequest }> {
  const contentType = request.headers.get('content-type') ?? ''
  if (!/^multipart\/form-data\s*;/i.test(contentType) || !/\bboundary=/i.test(contentType)) {
    fail(415, 'UNSUPPORTED_CONTENT_TYPE', 'A multipart/form-data request is required.')
  }

  const declaredLength = parseContentLength(request.headers.get('content-length'))
  if (declaredLength !== null && declaredLength > GALLERY_IMAGE_MAX_REQUEST_BYTES) {
    fail(413, 'REQUEST_TOO_LARGE', 'The request body exceeds the processing limit.')
  }

  const encodedBody = await request.arrayBuffer()
  if (encodedBody.byteLength === 0) fail(400, 'EMPTY_BODY', 'The request body is empty.')
  if (encodedBody.byteLength > GALLERY_IMAGE_MAX_REQUEST_BYTES) {
    fail(413, 'REQUEST_TOO_LARGE', 'The request body exceeds the processing limit.')
  }

  let form: FormData
  try {
    form = await new Request('https://gallery-image.invalid/', {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: encodedBody,
    }).formData()
  } catch {
    fail(400, 'INVALID_MULTIPART', 'The multipart request could not be parsed.')
  }

  const allowedFields = new Set(expectedFields)
  const seen = new Set<string>()
  for (const [name] of form.entries()) {
    if (!allowedFields.has(name)) fail(400, 'UNEXPECTED_FIELD', 'The request contains an unexpected field.')
    if (seen.has(name)) fail(400, 'DUPLICATE_FIELD', 'The request contains a duplicate field.')
    seen.add(name)
  }
  for (const name of expectedFields) {
    if (!seen.has(name)) fail(400, 'MISSING_FIELD', 'The request is missing a required field.')
  }

  const protocolVersion = requiredText(form, 'protocol_version', 1)
  if (protocolVersion !== GALLERY_IMAGE_PROTOCOL_VERSION) {
    fail(400, 'UNSUPPORTED_PROTOCOL', 'The image processing protocol version is unsupported.')
  }
  const requestId = requiredText(form, 'request_id', 128)
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/.test(requestId)) {
    fail(400, 'INVALID_REQUEST_ID', 'The request ID is invalid.')
  }
  const declaredMimeType = requiredText(form, 'declared_mime_type', 32)
  if (!ALLOWED_MIME_TYPES.has(declaredMimeType as GalleryImageAllowedMimeType)) {
    fail(415, 'UNSUPPORTED_IMAGE_TYPE', 'Only JPEG, PNG, and static WebP are supported.')
  }
  const originalFilename = requiredText(form, 'original_filename', 255)
  if (/[/\\\0\r\n]/.test(originalFilename)) {
    fail(400, 'INVALID_FILENAME', 'The original filename is invalid.')
  }
  const imagePart = form.get('image')
  if (!(imagePart instanceof File)) fail(400, 'INVALID_IMAGE_FIELD', 'The image field must be a file.')
  if (imagePart.size === 0) fail(400, 'EMPTY_IMAGE', 'The image is empty.')
  if (imagePart.size > GALLERY_IMAGE_MAX_FILE_BYTES) {
    fail(413, 'IMAGE_TOO_LARGE', 'The image exceeds the 10 MiB limit.')
  }
  if (imagePart.type && imagePart.type !== declaredMimeType) {
    fail(400, 'PART_MIME_MISMATCH', 'The image part MIME type does not match the declared MIME type.')
  }

  return {
    form,
    request: {
      protocolVersion: GALLERY_IMAGE_PROTOCOL_VERSION,
      requestId,
      declaredMimeType: declaredMimeType as GalleryImageAllowedMimeType,
      originalFilename,
      image: await imagePart.arrayBuffer(),
    },
  }
}

function requiredText(form: FormData, name: string, maximumLength: number): string {
  const value = form.get(name)
  if (typeof value !== 'string' || value.length === 0 || value.length > maximumLength) {
    fail(400, 'INVALID_FIELD', 'A required text field is invalid.')
  }
  return value
}

function parseContentLength(value: string | null): number | null {
  if (value === null) return null
  if (!/^\d+$/.test(value)) fail(400, 'INVALID_CONTENT_LENGTH', 'The Content-Length header is invalid.')
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) fail(400, 'INVALID_CONTENT_LENGTH', 'The Content-Length header is invalid.')
  return parsed
}

function fail(status: number, code: string, message: string): never {
  throw new GalleryImageRequestError(status, code, message)
}
