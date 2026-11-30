const BASE_HEADERS = {
  'cache-control': 'no-store',
  'content-type': 'application/json; charset=utf-8',
  'x-content-type-options': 'nosniff',
} as const

export interface GalleryHttpResponseOptions {
  status?: number
  requestId?: string
  headers?: HeadersInit
}

export interface GalleryHttpErrorOptions extends GalleryHttpResponseOptions {
  field?: string
}

const PUBLIC_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  INVALID_REQUEST: 'The request is invalid.',
  PREVIEW_PROCESSING: 'An existing preview attempt has not completed.',
  METHOD_NOT_ALLOWED: 'The request method is not allowed.',
  UNSUPPORTED_MEDIA_TYPE: 'The request content type is not supported.',
  INVALID_JSON: 'The request JSON is invalid.',
  INVALID_JSON_TOP_LEVEL: 'The request JSON is invalid.',
  INVALID_CONTENT_LENGTH: 'The request body length is invalid.',
  BODY_TOO_LARGE: 'The request body is too large.',
  BODY_READ_FAILED: 'The request body could not be read.',
  BODY_LENGTH_MISMATCH: 'The request body length is invalid.',
  GALLERY_UPLOAD_DISABLED: 'Gallery uploads are currently unavailable.',
  GALLERY_MAINTENANCE: 'Gallery changes are temporarily unavailable for maintenance.',
  GALLERY_MAINTENANCE_CONFIGURATION_INVALID: 'Gallery changes are unavailable because maintenance configuration is invalid.',
  REQUEST_CONTEXT_UNAVAILABLE: 'The request could not be verified.',
  TURNSTILE_INVALID: 'The human verification is invalid.',
  TURNSTILE_UNAVAILABLE: 'The human verification service is unavailable.',
  RATE_LIMITED: 'Too many requests were received.',
  RATE_LIMIT_UNAVAILABLE: 'The request limit could not be verified.',
  CREATE_DRAFT_FAILED: 'The draft could not be created.',
  UPLOAD_TOKEN_REQUIRED: 'An upload token is required.',
  IDEMPOTENCY_REQUIRED: 'An idempotency key is required.',
  IDEMPOTENCY_CONFLICT: 'The idempotency key was already used for a different request.',
  UPLOAD_NOT_AUTHORIZED: 'The upload is not authorized.',
  INVALID_MULTIPART_CONTENT_TYPE: 'The upload content type is not supported.',
  INVALID_MULTIPART_BODY: 'The upload body is invalid.',
  INVALID_MULTIPART_FIELDS: 'The upload fields are invalid.',
  INVALID_METADATA: 'The photo metadata is invalid.',
  INVALID_IMAGE: 'The image is invalid.',
  IMAGE_TOO_LARGE: 'The image is too large.',
  UNSUPPORTED_IMAGE_TYPE: 'The image type is not supported.',
  IMAGE_VALIDATION_UNAVAILABLE: 'The image could not be verified.',
  SUBMISSION_NOT_UPLOADABLE: 'The submission no longer accepts uploads.',
  UPLOAD_PERSISTENCE_FAILED: 'The photo record could not be saved.',
  UPLOAD_FAILED: 'The photo could not be uploaded.',
  FINALIZE_NOT_AUTHORIZED: 'The submission cannot be finalized with this authorization.',
  FINALIZE_NOT_READY: 'The submission is not ready to be finalized.',
  FINALIZE_CONFLICT: 'The submission changed before it could be finalized.',
  FINALIZE_FAILED: 'The submission could not be finalized.',
  INTERNAL_ERROR: 'The request could not be completed.',
}

export function galleryJsonSuccess(
  data: unknown,
  options: Readonly<GalleryHttpResponseOptions> = {},
): Response {
  const body: Record<string, unknown> = { data }
  if (options.requestId) body.requestId = options.requestId
  return galleryJson(body, options.status ?? 200, options.headers)
}

export function galleryJsonError(
  code: string,
  options: Readonly<GalleryHttpErrorOptions> = {},
): Response {
  const safeCode = Object.hasOwn(PUBLIC_ERROR_MESSAGES, code) ? code : 'INTERNAL_ERROR'
  const error: Record<string, string> = {
    code: safeCode,
    message: PUBLIC_ERROR_MESSAGES[safeCode] as string,
  }
  if (options.field && /^[a-z][a-zA-Z0-9_.-]{0,63}$/.test(options.field)) error.field = options.field
  const body: Record<string, unknown> = { error }
  if (options.requestId) body.requestId = options.requestId
  return galleryJson(body, options.status ?? 500, options.headers)
}

function galleryJson(body: unknown, status: number, extraHeaders: HeadersInit | undefined): Response {
  const headers = new Headers(extraHeaders)
  for (const [name, value] of Object.entries(BASE_HEADERS)) headers.set(name, value)
  return new Response(JSON.stringify(body), { status, headers })
}
