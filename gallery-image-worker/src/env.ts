export interface GalleryImageWorkerEnv {
  IMAGES: ImagesBinding
  GALLERY_IMAGE_PROCESSING_ENABLED?: string
  GALLERY_IMAGE_ENVIRONMENT?: string
  GALLERY_WATERMARK_FONT_URL?: string
}

const GALLERY_IMAGE_ENVIRONMENTS = new Set(['preview', 'production'])
export function isGalleryImageProcessingEnabled(env: GalleryImageWorkerEnv): boolean {
  return env.GALLERY_IMAGE_PROCESSING_ENABLED === 'true'
    && typeof env.GALLERY_IMAGE_ENVIRONMENT === 'string'
    && GALLERY_IMAGE_ENVIRONMENTS.has(env.GALLERY_IMAGE_ENVIRONMENT)
    && isTrustedGalleryWatermarkFontUrl(env.GALLERY_WATERMARK_FONT_URL)
}

function isTrustedGalleryWatermarkFontUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:'
      && url.hostname.length > 0
      && url.pathname.length > 1
      && url.search === ''
      && url.hash === ''
      && url.username === ''
      && url.password === ''
  } catch {
    return false
  }
}
