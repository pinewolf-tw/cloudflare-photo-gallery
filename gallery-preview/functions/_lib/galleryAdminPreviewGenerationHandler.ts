import { authenticateGalleryAdmin } from './galleryAdminAccess.ts'
import type { GalleryPreviewEnv } from './env.ts'
import { hasVerifiedEmptyRequestBody } from './galleryEmptyRequestBody.ts'
import { galleryJsonError, galleryJsonSuccess } from './galleryHttp.ts'
import { isCanonicalGalleryPhotoId } from './galleryAdminPreviewModel.ts'
import {
  createGalleryAdminPreviewGenerateDiagnosticReporter,
  type GalleryAdminPreviewGenerateDiagnosticRecord,
  type GalleryAdminPreviewGenerateDiagnosticReporter,
  withAuthenticatedGalleryAdminPreviewStage,
} from './galleryAdminPreviewGenerationDiagnostics.ts'
import type {
  GalleryAdminPreviewWorkflowResult,
} from './galleryAdminPreviewWorkflowCoordinator.ts'

export interface GalleryAdminPreviewGenerationService {
  processPendingPhoto(photoId: string): Promise<GalleryAdminPreviewWorkflowResult>
}

export interface GalleryAdminPreviewGenerationHandlerDependencies {
  readonly environment: Readonly<GalleryPreviewEnv>
  readonly createGenerationService: (
    reportDiagnostic?: GalleryAdminPreviewGenerateDiagnosticReporter,
  ) => GalleryAdminPreviewGenerationService
  readonly authenticate?: typeof authenticateGalleryAdmin
  readonly writeDiagnostic?: (
    record: Readonly<GalleryAdminPreviewGenerateDiagnosticRecord>,
  ) => void
}

const PATH = /^\/api\/admin\/gallery\/photos\/(photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/preview\/generate$/u

export function createGalleryAdminPreviewGenerationHandler(
  dependencies: Readonly<GalleryAdminPreviewGenerationHandlerDependencies>,
): (request: Request) => Promise<Response> {
  const authenticate = dependencies.authenticate ?? authenticateGalleryAdmin
  return async (request: Request): Promise<Response> => {
    let stageCategory: GalleryAdminPreviewGenerateDiagnosticRecord['category'] | null | undefined
    let diagnosticDetail: string | undefined
    const reportDiagnostic = createGalleryAdminPreviewGenerateDiagnosticReporter(
      dependencies.environment,
      (record) => {
        if (record.category !== 'AUTHENTICATION_EXCEPTION') {
          stageCategory = stageCategory === undefined || stageCategory === record.category
            ? record.category
            : null
          diagnosticDetail = stageCategory === null ? undefined : record.detail
        }
        try {
          (dependencies.writeDiagnostic ?? ((entry) => console.warn(entry)))(record)
        } catch {
          // Log delivery must not affect the request-local stage collector.
        }
      },
    )
    let authentication
    try {
      authentication = await authenticate(request, dependencies.environment)
    } catch {
      reportDiagnostic?.('AUTHENTICATION_EXCEPTION')
      return error('INTERNAL_ERROR', 503)
    }
    if (!authentication.ok) return privateNoStore(authentication.response)

    if (request.method !== 'POST') {
      return error('METHOD_NOT_ALLOWED', 405, { allow: 'POST' })
    }
    const url = new URL(request.url)
    const match = PATH.exec(url.pathname)
    if (!match || url.search !== '' || !await hasVerifiedEmptyRequestBody(request)) {
      return error('INVALID_REQUEST', 400)
    }
    const photoId = match[1] as string
    if (!isCanonicalGalleryPhotoId(photoId)) return error('INVALID_REQUEST', 400)

    let service: GalleryAdminPreviewGenerationService
    try {
      service = dependencies.createGenerationService(reportDiagnostic)
    } catch {
      reportDiagnostic?.('COMPOSITION_ROOT_FAILURE')
      return authenticatedError('INTERNAL_ERROR', 503)
    }

    let result: GalleryAdminPreviewWorkflowResult
    try {
      result = await service.processPendingPhoto(photoId)
    } catch {
      reportDiagnostic?.('WORKFLOW_EXCEPTION')
      return authenticatedError('INTERNAL_ERROR', 503)
    }
    const outcome = classifyResult(result)
    if (outcome === null) reportDiagnostic?.('WORKFLOW_RESULT_INVALID')
    if (outcome === 'READY_CONFIRMED') {
      return privateNoStore(galleryJsonSuccess({ status: 'ready' }))
    }
    if (outcome === 'PREVIEW_PROCESSING') {
      return error('PREVIEW_PROCESSING', 409)
    }
    if (outcome === 'STATE_CHANGED'
      || outcome === 'INITIALIZE_NOT_CONFIRMED'
      || outcome === 'CLAIM_NOT_CONFIRMED') {
      return stageCategory ? authenticatedError('INVALID_REQUEST', 409) : error('INVALID_REQUEST', 409)
    }
    return authenticatedError('INTERNAL_ERROR', 503)

    function authenticatedError(code: string, status: number): Response {
      return withAuthenticatedGalleryAdminPreviewStage(
        error(code, status), dependencies.environment, stageCategory, diagnosticDetail,
      )
    }
  }
}

function classifyResult(value: unknown): GalleryAdminPreviewWorkflowResult['outcome'] | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  let prototype: object | null
  let keys: (string | symbol)[]
  let descriptors: PropertyDescriptorMap
  try {
    prototype = Object.getPrototypeOf(value)
    keys = Reflect.ownKeys(value)
    descriptors = Object.getOwnPropertyDescriptors(value)
  } catch {
    return null
  }
  const expected = ['outcome', 'safeRetry', 'cleanupAllowed']
  if ((prototype !== Object.prototype && prototype !== null)
    || keys.length !== expected.length
    || keys.some((key) => typeof key !== 'string' || !expected.includes(key))) return null
  const outcome = dataValue(descriptors.outcome)
  const safeRetry = dataValue(descriptors.safeRetry)
  const cleanupAllowed = dataValue(descriptors.cleanupAllowed)
  if (![
    'READY_CONFIRMED', 'INITIALIZE_NOT_CONFIRMED', 'CLAIM_NOT_CONFIRMED',
    'PREVIEW_PROCESSING', 'STATE_CHANGED', 'OUTCOME_UNKNOWN', 'DATA_INTEGRITY_FAILURE',
  ].includes(String(outcome)) || safeRetry !== 'FORBIDDEN' || cleanupAllowed !== false) return null
  return outcome as GalleryAdminPreviewWorkflowResult['outcome']
}

function dataValue(descriptor: PropertyDescriptor | undefined): unknown {
  return descriptor && descriptor.enumerable === true && 'value' in descriptor
    ? descriptor.value
    : undefined
}

function error(code: string, status: number, headers?: HeadersInit): Response {
  return privateNoStore(galleryJsonError(code, { status, headers }))
}

function privateNoStore(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set('cache-control', 'private, no-store')
  headers.set('x-content-type-options', 'nosniff')
  return new Response(response.body, { status: response.status, headers })
}
