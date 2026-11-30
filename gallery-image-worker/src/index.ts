import { CloudflareImagesGalleryProcessor } from '../../gallery-preview/functions/_lib/cloudflareImagesGalleryProcessor.ts'
import { DEFAULT_GALLERY_WATERMARK_CONFIG } from '../../src/gallery/policy.ts'
import type {
  GalleryImageProcessingResult,
  GalleryValidatedImage,
} from '../../src/gallery/imageProcessor.ts'
import type { GalleryImageWorkerEnv } from './env.ts'
import { isGalleryImageProcessingEnabled } from './env.ts'
import {
  GALLERY_IMAGE_PROCESS_PATH,
  GALLERY_IMAGE_PROTOCOL_VERSION,
  GALLERY_IMAGE_VALIDATE_PATH,
  type GalleryImageWorkerErrorBody,
  type GalleryImageWorkerSuccessMetadata,
  type GalleryImageWorkerValidationMetadata,
} from './protocol.ts'
import {
  GalleryImageRequestError,
  parseGalleryImageRequest,
  parseGalleryImageValidationRequest,
} from './requestValidation.ts'

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
} as const

export async function handleGalleryImageWorkerRequest(
  request: Request,
  env: GalleryImageWorkerEnv,
): Promise<Response> {
  const url = new URL(request.url)
  const isProcess = url.pathname === GALLERY_IMAGE_PROCESS_PATH
  const isValidate = url.pathname === GALLERY_IMAGE_VALIDATE_PATH
  if (!isProcess && !isValidate) return errorResponse(404, 'NOT_FOUND', 'Not found.')
  if (request.method !== 'POST') return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.', { allow: 'POST' })
  if (!isGalleryImageProcessingEnabled(env)) {
    return errorResponse(503, 'PROCESSING_DISABLED', 'Image processing is not enabled.')
  }

  try {
    if (isValidate) return await validateOnlyResponse(request, env)
    const parsed = await parseGalleryImageRequest(request)
    const processor = new CloudflareImagesGalleryProcessor(env.IMAGES, {
      watermarkFontUrl: env.GALLERY_WATERMARK_FONT_URL as string,
    })
    const source = {
      bytes: parsed.image,
      declaredMimeType: parsed.declaredMimeType,
      originalFilename: parsed.originalFilename,
    }
    const validated = await processor.validate(source)
    const canonical = await processor.stripMetadata(source, validated)
    const result = await processor.render({
      input: canonical,
      photographerName: parsed.photographerName,
      watermark: DEFAULT_GALLERY_WATERMARK_CONFIG,
      display: { format: 'image/webp', maxLongestEdge: 1_920, stripMetadata: true },
      thumbnail: { format: 'image/webp', maxLongestEdge: 480, stripMetadata: true },
    })
    return successResponse(parsed.requestId, validated, result)
  } catch (error) {
    if (error instanceof GalleryImageRequestError) {
      return errorResponse(error.status, error.code, error.message)
    }
    return errorResponse(422, 'IMAGE_PROCESSING_FAILED', 'The image could not be processed.')
  }
}

async function validateOnlyResponse(request: Request, env: GalleryImageWorkerEnv): Promise<Response> {
  const parsed = await parseGalleryImageValidationRequest(request)
  const processor = new CloudflareImagesGalleryProcessor(env.IMAGES, {
    watermarkFontUrl: env.GALLERY_WATERMARK_FONT_URL as string,
  })
  const validated = await processor.validate({
    bytes: parsed.image,
    declaredMimeType: parsed.declaredMimeType,
    originalFilename: parsed.originalFilename,
  })
  const body: GalleryImageWorkerValidationMetadata = {
    protocolVersion: GALLERY_IMAGE_PROTOCOL_VERSION,
    requestId: parsed.requestId,
    source: {
      detectedMimeType: validated.detectedMimeType,
      width: validated.width,
      height: validated.height,
      orientation: validated.orientation,
      isAnimated: validated.isAnimated,
      sha256: validated.sha256,
    },
    validation: {
      decoder: 'cloudflare-images',
      probeFormat: 'image/webp',
    },
  }
  return new Response(JSON.stringify(body), { status: 200, headers: JSON_HEADERS })
}

function successResponse(
  requestId: string,
  validated: GalleryValidatedImage,
  result: GalleryImageProcessingResult,
): Response {
  const metadata: GalleryImageWorkerSuccessMetadata = {
    protocolVersion: GALLERY_IMAGE_PROTOCOL_VERSION,
    requestId,
    source: {
      detectedMimeType: validated.detectedMimeType,
      width: validated.width,
      height: validated.height,
      orientation: validated.orientation,
      sha256: validated.sha256,
    },
    watermarkText: result.watermarkText,
    display: {
      mimeType: result.display.mimeType,
      width: result.display.width,
      height: result.display.height,
    },
    thumbnail: {
      mimeType: result.thumbnail.mimeType,
      width: result.thumbnail.width,
      height: result.thumbnail.height,
    },
  }
  const body = new FormData()
  body.set('metadata', JSON.stringify(metadata))
  body.set('display', new Blob([result.display.bytes], { type: 'image/webp' }), 'display.webp')
  body.set('thumbnail', new Blob([result.thumbnail.bytes], { type: 'image/webp' }), 'thumbnail.webp')
  return new Response(body, { status: 200, headers: { 'cache-control': 'no-store' } })
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  extraHeaders: HeadersInit = {},
): Response {
  const body: GalleryImageWorkerErrorBody = { ok: false, error: { code, message } }
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  })
}

export default {
  fetch(request: Request, env: GalleryImageWorkerEnv): Promise<Response> {
    return handleGalleryImageWorkerRequest(request, env)
  },
} satisfies ExportedHandler<GalleryImageWorkerEnv>
