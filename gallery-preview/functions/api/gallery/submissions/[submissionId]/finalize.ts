import type { GalleryService } from '../../../../../../src/gallery/service.ts'
import type { GalleryFinalizeSubmissionHandler } from '../../../../_lib/galleryFinalizeSubmissionHandler.ts'
import { createGalleryFinalizeSubmissionHandler } from '../../../../_lib/galleryFinalizeSubmissionHandler.ts'
import { galleryJsonError } from '../../../../_lib/galleryHttp.ts'
import {
  createGalleryRateLimitComposition,
  type GalleryRateLimitComposition,
} from '../../../../_lib/galleryRateLimitComposition.ts'
import { createGalleryPreviewService } from '../../../../_lib/galleryServiceFactory.ts'
import type { GalleryPreviewEnv } from '../../../../_lib/env.ts'

const FINALIZE_PATH_PATTERN = /^\/api\/gallery\/submissions\/submission_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/finalize$/u
const RATE_LIMIT_TIMEOUT_MS = 5_000

interface GalleryFinalizeSubmissionRouteDependencies {
  readonly createHandler?: typeof createGalleryFinalizeSubmissionHandler
  readonly createService?: (env: GalleryPreviewEnv) => Pick<GalleryService, 'finalizeFanSubmission'>
  readonly createRateLimit?: (
    env: GalleryPreviewEnv,
    options: Readonly<{ timeoutMs: number }>,
  ) => Pick<GalleryRateLimitComposition, 'reserveFinalizeAttempt'>
}

export function createGalleryFinalizeSubmissionRoute(
  dependencies: Readonly<GalleryFinalizeSubmissionRouteDependencies> = {},
): PagesFunction<GalleryPreviewEnv> {
  const createHandler = dependencies.createHandler ?? createGalleryFinalizeSubmissionHandler
  const createService = dependencies.createService ?? createGalleryPreviewService
  const createRateLimit = dependencies.createRateLimit ?? createGalleryRateLimitComposition

  return async ({ request, env }): Promise<Response> => {
    // The gate must remain before URL parsing, body reads, dependency
    // construction, and access to every protected Preview binding.
    if (env?.GALLERY_ANONYMOUS_UPLOAD_ENABLED !== 'true') {
      return galleryJsonError('GALLERY_UPLOAD_DISABLED', { status: 503 })
    }

    if (request.method !== 'POST') {
      return galleryJsonError('METHOD_NOT_ALLOWED', { status: 405, headers: { allow: 'POST' } })
    }
    const url = new URL(request.url)
    if (url.search !== '' || !FINALIZE_PATH_PATTERN.test(url.pathname)) {
      return galleryJsonError('INVALID_REQUEST', { status: 400 })
    }

    let rateLimit: Pick<GalleryRateLimitComposition, 'reserveFinalizeAttempt'>
    let service: Pick<GalleryService, 'finalizeFanSubmission'>
    try {
      rateLimit = createRateLimit(env, { timeoutMs: RATE_LIMIT_TIMEOUT_MS })
      service = createService(env)
    } catch {
      return galleryJsonError('FINALIZE_FAILED', { status: 503 })
    }

    let handler: GalleryFinalizeSubmissionHandler
    try {
      handler = createHandler({ environment: env, rateLimit, service })
    } catch {
      return galleryJsonError('FINALIZE_FAILED', { status: 503 })
    }
    return handler(request)
  }
}

export const onRequest = createGalleryFinalizeSubmissionRoute()
