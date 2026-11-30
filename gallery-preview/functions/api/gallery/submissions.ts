import type { GalleryService } from '../../../../src/gallery/service.ts'
import {
  createGalleryCreateDraftHandler,
  GalleryCreateDraftTurnstileError,
  type GalleryCreateDraftTurnstileInput,
} from '../../_lib/galleryCreateDraftHandler.ts'
import { galleryJsonError } from '../../_lib/galleryHttp.ts'
import {
  createGalleryRateLimitComposition,
  type GalleryRateLimitComposition,
} from '../../_lib/galleryRateLimitComposition.ts'
import { createGalleryPreviewService } from '../../_lib/galleryServiceFactory.ts'
import {
  GalleryTurnstileError,
  verifyGalleryTurnstile,
  type GalleryTurnstileDiagnosticCategory,
  type GalleryTurnstileVerificationResult,
} from '../../_lib/galleryTurnstile.ts'
import type { GalleryPreviewEnv } from '../../_lib/env.ts'

const DRAFT_PATH = '/api/gallery/submissions'
const RATE_LIMIT_TIMEOUT_MS = 5_000
const TURNSTILE_DIAGNOSTIC_EVENT = 'GALLERY_TURNSTILE_DIAGNOSTIC'

interface GalleryTurnstileDiagnosticRecord {
  readonly event: typeof TURNSTILE_DIAGNOSTIC_EVENT
  readonly category: GalleryTurnstileDiagnosticCategory
}

interface GalleryCreateDraftRouteDependencies {
  readonly fetcher?: typeof fetch
  readonly createService?: (env: GalleryPreviewEnv) => Pick<GalleryService, 'createFanDraft'>
  readonly createRateLimit?: (
    env: GalleryPreviewEnv,
    options: Readonly<{ timeoutMs: number }>,
  ) => Pick<GalleryRateLimitComposition, 'reserveCreateDraft'>
  readonly writeDiagnostic?: (record: Readonly<GalleryTurnstileDiagnosticRecord>) => void
}

export function createGalleryCreateDraftRoute(
  dependencies: Readonly<GalleryCreateDraftRouteDependencies> = {},
): PagesFunction<GalleryPreviewEnv> {
  const fetcher = dependencies.fetcher ?? ((input, init) => fetch(input, init))
  const createService = dependencies.createService ?? createGalleryPreviewService
  const createRateLimit = dependencies.createRateLimit ?? createGalleryRateLimitComposition
  const writeDiagnostic = dependencies.writeDiagnostic ?? ((record) => console.warn(record))

  return async ({ request, env }): Promise<Response> => {
    // This direct check must remain before URL parsing, body reads, dependency
    // construction, and access to every other environment binding.
    if (env?.GALLERY_ANONYMOUS_UPLOAD_ENABLED !== 'true') {
      return galleryJsonError('GALLERY_UPLOAD_DISABLED', { status: 503 })
    }

    if (request.method !== 'POST') {
      return galleryJsonError('METHOD_NOT_ALLOWED', { status: 405, headers: { allow: 'POST' } })
    }
    const url = new URL(request.url)
    if (url.pathname !== DRAFT_PATH || url.search !== '') {
      return galleryJsonError('INVALID_REQUEST', { status: 400 })
    }

    let expectedTurnstileHostname: string
    let turnstileSecret: string | undefined
    let service: Pick<GalleryService, 'createFanDraft'>
    let rateLimit: Pick<GalleryRateLimitComposition, 'reserveCreateDraft'>
    try {
      expectedTurnstileHostname = env.TURNSTILE_EXPECTED_HOSTNAMES ?? ''
      turnstileSecret = env.TURNSTILE_SECRET_KEY
      rateLimit = createRateLimit(env, { timeoutMs: RATE_LIMIT_TIMEOUT_MS })
      service = createService(env)
    } catch {
      return galleryJsonError('CREATE_DRAFT_FAILED', { status: 503 })
    }

    const handler = createGalleryCreateDraftHandler({
      environment: env,
      expectedTurnstileHostname,
      rateLimit,
      service,
      verifyTurnstile: (input) => verifyTurnstileForDraft(
        input,
        turnstileSecret,
        fetcher,
        env.GALLERY_ENVIRONMENT === 'preview-test' && env.GALLERY_DIAGNOSTICS_ENABLED === 'true'
          ? (category) => writeDiagnostic(Object.freeze({ event: TURNSTILE_DIAGNOSTIC_EVENT, category }))
          : undefined,
      ),
    })
    return handler(request)
  }
}

async function verifyTurnstileForDraft(
  input: Readonly<GalleryCreateDraftTurnstileInput>,
  secretKey: string | undefined,
  fetcher: typeof fetch,
  reportDiagnostic: ((category: GalleryTurnstileDiagnosticCategory) => void) | undefined,
): Promise<GalleryTurnstileVerificationResult> {
  try {
    return await verifyGalleryTurnstile({
      token: input.token,
      secretKey,
      expectedHostname: input.expectedHostname,
      expectedAction: input.expectedAction,
      siteverifyIdempotencyKey: input.siteverifyIdempotencyKey,
      fetcher,
      reportDiagnostic,
    })
  } catch (error) {
    if (error instanceof GalleryTurnstileError && error.code === 'INVALID_TOKEN') {
      throw new GalleryCreateDraftTurnstileError('INVALID')
    }
    throw new GalleryCreateDraftTurnstileError('UNAVAILABLE')
  }
}

export const onRequest = createGalleryCreateDraftRoute()
