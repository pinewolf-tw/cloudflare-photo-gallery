import type { GalleryPreviewEnv } from './env.ts'
import { GalleryImageWorkerClientError } from './galleryImageWorkerClient.ts'

const IMAGE_CHECK_CODES = new Set([
  'INVALID_REQUEST', 'INVALID_SOURCE', 'WORKER_UNAVAILABLE', 'WORKER_REJECTED', 'PROCESSING_DISABLED',
  'INVALID_WORKER_RESPONSE', 'PROTOCOL_MISMATCH', 'SOURCE_MISMATCH', 'WATERMARK_MISMATCH',
  'RESPONSE_TOO_LARGE', 'INVALID_DERIVATIVE', 'DERIVATIVE_MISMATCH', 'DERIVATIVE_METADATA_PRESENT',
  'ANIMATED_IMAGE_NOT_ALLOWED', 'DIMENSIONS_TOO_LARGE', 'EMPTY_FILE', 'FILE_TOO_LARGE',
  'INCOMPLETE_WEBP', 'INVALID_DIMENSIONS', 'INVALID_WEBP_HEADER', 'INVALID_WEBP_IMAGE',
  'INVALID_WEBP_LENGTH', 'INVALID_WEBP_PADDING', 'PIXEL_LIMIT_EXCEEDED', 'TOO_MANY_CHUNKS',
  'TRAILING_BYTES', 'TRUNCATED_CONTAINER', 'TRUNCATED_WEBP', 'UNSUPPORTED_FORMAT', 'WEBP_DIMENSION_MISMATCH',
])

export function imageProcessingDiagnostic(cause: unknown): string | undefined {
  if (!(cause instanceof GalleryImageWorkerClientError)) return undefined
  const status = cause.workerStatus
  const check = cause.validationCheck ?? cause.code
  const code = IMAGE_CHECK_CODES.has(check) ? check : 'UNCLASSIFIED'
  const part = cause.derivative === 'display' || cause.derivative === 'thumbnail' ? cause.derivative : 'none'
  const metadata = ['EXIF', 'XMP', 'ICC', 'VP8X_FLAGS'].includes(cause.metadata ?? '') ? cause.metadata : 'none'
  const http = typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : 'none'
  return `worker-http=${http};check=${code};part=${part};metadata=${metadata}`
}

export const GALLERY_ADMIN_PREVIEW_GENERATE_DIAGNOSTIC_EVENT =
  'GALLERY_ADMIN_PREVIEW_GENERATE_DIAGNOSTIC' as const

export const GALLERY_ADMIN_PREVIEW_GENERATE_DIAGNOSTIC_CATEGORIES = Object.freeze([
  'AUTHENTICATION_EXCEPTION',
  'COMPOSITION_ROOT_FAILURE',
  'PENDING_READ_FAILURE',
  'PENDING_INTEGRITY_FAILURE',
  'INITIALIZATION_SERVICE_EXCEPTION',
  'INITIALIZATION_EXECUTION_EXCEPTION',
  'INITIALIZATION_METADATA_INVALID',
  'INITIALIZATION_DISPATCH_UNKNOWN',
  'INITIALIZATION_RECONCILIATION_AMBIGUOUS',
  'INITIALIZATION_INTEGRITY_FAILURE',
  'POST_CLAIM_READ_FAILURE',
  'ORIGINAL_READ_FAILURE',
  'IMAGE_WORKER_UNAVAILABLE',
  'IMAGE_WORKER_REJECTED',
  'IMAGE_PROCESSING_UNCONFIRMED',
  'IMAGE_THUMBNAIL_VALIDATION_FAILED',
  'PREVIEW_PUBLICATION_NOT_CONFIRMED',
  'PREVIEW_READY_NOT_CONFIRMED',
  'WORKFLOW_EXCEPTION',
  'WORKFLOW_RESULT_INVALID',
] as const)

export const GALLERY_ADMIN_PREVIEW_DIAGNOSTIC_CAPABILITY_HEADER =
  'X-Gallery-Preview-Diagnostic-Capability' as const
export const GALLERY_ADMIN_PREVIEW_DIAGNOSTIC_CAPABILITY = 'v1' as const
export const GALLERY_ADMIN_PREVIEW_DIAGNOSTIC_STAGE_HEADER =
  'X-Gallery-Preview-Diagnostic-Stage' as const

export const GALLERY_ADMIN_PREVIEW_DIAGNOSTIC_STAGES = Object.freeze([
  'v1.composition-root-failure',
  'v1.pending-read-failure',
  'v1.pending-integrity-failure',
  'v1.initialization-service-exception',
  'v1.initialization-execution-exception',
  'v1.initialization-metadata-invalid',
  'v1.initialization-dispatch-unknown',
  'v1.initialization-reconciliation-ambiguous',
  'v1.initialization-integrity-failure',
  'v1.post-claim-read-failure',
  'v1.original-read-failure',
  'v1.image-worker-unavailable',
  'v1.image-worker-rejected',
  'v1.image-processing-unconfirmed',
  'v1.image-thumbnail-validation-failed',
  'v1.preview-publication-not-confirmed',
  'v1.preview-ready-not-confirmed',
  'v1.authorized-failure-unclassified',
] as const)

export type GalleryAdminPreviewDiagnosticStage =
  typeof GALLERY_ADMIN_PREVIEW_DIAGNOSTIC_STAGES[number]

export type GalleryAdminPreviewGenerateDiagnosticCategory =
  typeof GALLERY_ADMIN_PREVIEW_GENERATE_DIAGNOSTIC_CATEGORIES[number]

export interface GalleryAdminPreviewGenerateDiagnosticRecord {
  readonly event: typeof GALLERY_ADMIN_PREVIEW_GENERATE_DIAGNOSTIC_EVENT
  readonly category: GalleryAdminPreviewGenerateDiagnosticCategory
  readonly detail?: string
}

export type GalleryAdminPreviewGenerateDiagnosticReporter = (
  category: GalleryAdminPreviewGenerateDiagnosticCategory,
  cause?: unknown,
) => void

export function createGalleryAdminPreviewGenerateDiagnosticReporter(
  environment: Readonly<GalleryPreviewEnv>,
  writer: (record: Readonly<GalleryAdminPreviewGenerateDiagnosticRecord>) => void,
): GalleryAdminPreviewGenerateDiagnosticReporter | undefined {
  if (!galleryAdminPreviewDiagnosticsEnabled(environment)) return undefined

  return (category, cause) => {
    if (!GALLERY_ADMIN_PREVIEW_GENERATE_DIAGNOSTIC_CATEGORIES.includes(category)) return
    try {
      const detail = imageProcessingDiagnostic(cause)
      writer(Object.freeze({
        event: GALLERY_ADMIN_PREVIEW_GENERATE_DIAGNOSTIC_EVENT,
        category,
        ...(detail ? { detail } : {}),
      }))
    } catch {
      // Diagnostics must never alter the fail-closed request result.
    }
  }
}

export function galleryAdminPreviewDiagnosticsEnabled(
  environment: Readonly<GalleryPreviewEnv>,
): boolean {
  try {
    return environment.GALLERY_ENVIRONMENT === 'preview-test'
      && environment.GALLERY_DIAGNOSTICS_ENABLED === 'true'
  } catch {
    return false
  }
}

export function withAuthenticatedGalleryAdminPreviewCapability(
  response: Response,
  environment: Readonly<GalleryPreviewEnv>,
): Response {
  if (response.status !== 200 || !galleryAdminPreviewDiagnosticsEnabled(environment)) return response
  return withPrivateDiagnosticHeader(
    response,
    GALLERY_ADMIN_PREVIEW_DIAGNOSTIC_CAPABILITY_HEADER,
    GALLERY_ADMIN_PREVIEW_DIAGNOSTIC_CAPABILITY,
  )
}

export function withAuthenticatedGalleryAdminPreviewStage(
  response: Response,
  environment: Readonly<GalleryPreviewEnv>,
  category: GalleryAdminPreviewGenerateDiagnosticCategory | null | undefined,
  detail?: string,
): Response {
  if ((response.status !== 503 && response.status !== 409)
    || !galleryAdminPreviewDiagnosticsEnabled(environment)) return response
  const staged = withPrivateDiagnosticHeader(
    response,
    GALLERY_ADMIN_PREVIEW_DIAGNOSTIC_STAGE_HEADER,
    stageForCategory(category),
  )
  return detail
    ? withPrivateDiagnosticHeader(staged, 'X-Gallery-Preview-Diagnostic-Detail', detail)
    : staged
}

function stageForCategory(
  category: GalleryAdminPreviewGenerateDiagnosticCategory | null | undefined,
): GalleryAdminPreviewDiagnosticStage {
  const stages: Partial<Record<GalleryAdminPreviewGenerateDiagnosticCategory, GalleryAdminPreviewDiagnosticStage>> = {
    COMPOSITION_ROOT_FAILURE: 'v1.composition-root-failure',
    PENDING_READ_FAILURE: 'v1.pending-read-failure',
    PENDING_INTEGRITY_FAILURE: 'v1.pending-integrity-failure',
    INITIALIZATION_SERVICE_EXCEPTION: 'v1.initialization-service-exception',
    INITIALIZATION_EXECUTION_EXCEPTION: 'v1.initialization-execution-exception',
    INITIALIZATION_METADATA_INVALID: 'v1.initialization-metadata-invalid',
    INITIALIZATION_DISPATCH_UNKNOWN: 'v1.initialization-dispatch-unknown',
    INITIALIZATION_RECONCILIATION_AMBIGUOUS: 'v1.initialization-reconciliation-ambiguous',
    INITIALIZATION_INTEGRITY_FAILURE: 'v1.initialization-integrity-failure',
    POST_CLAIM_READ_FAILURE: 'v1.post-claim-read-failure',
    ORIGINAL_READ_FAILURE: 'v1.original-read-failure',
    IMAGE_WORKER_UNAVAILABLE: 'v1.image-worker-unavailable',
    IMAGE_WORKER_REJECTED: 'v1.image-worker-rejected',
    IMAGE_PROCESSING_UNCONFIRMED: 'v1.image-processing-unconfirmed',
    IMAGE_THUMBNAIL_VALIDATION_FAILED: 'v1.image-thumbnail-validation-failed',
    PREVIEW_PUBLICATION_NOT_CONFIRMED: 'v1.preview-publication-not-confirmed',
    PREVIEW_READY_NOT_CONFIRMED: 'v1.preview-ready-not-confirmed',
  }
  return category === undefined || category === null
    ? 'v1.authorized-failure-unclassified'
    : stages[category] ?? 'v1.authorized-failure-unclassified'
}

function withPrivateDiagnosticHeader(response: Response, name: string, value: string): Response {
  try {
    const headers = new Headers(response.headers)
    headers.set(name, value)
    headers.set('cache-control', 'private, no-store')
    headers.set('x-content-type-options', 'nosniff')
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  } catch {
    return response
  }
}
