import type { GalleryRateLimitDurableObject } from '../../../gallery-rate-limit-worker/src/galleryRateLimitDurableObject.ts'

export interface GalleryPreviewEnv {
  GALLERY_DB: D1Database
  GALLERY_BUCKET: R2Bucket
  GALLERY_IMAGE_PROCESSOR: Fetcher
  GALLERY_RATE_LIMITER: DurableObjectNamespace<GalleryRateLimitDurableObject>
  GALLERY_RATE_LIMIT_FINGERPRINT_SECRET: string
  GALLERY_ANONYMOUS_UPLOAD_ENABLED?: string
  GALLERY_MAINTENANCE_ENABLED?: string
  TURNSTILE_SECRET_KEY?: string
  TURNSTILE_EXPECTED_HOSTNAMES?: string
  GALLERY_ACCESS_TEAM_DOMAIN?: string
  GALLERY_ACCESS_AUD?: string
  GALLERY_ACCESS_ADMIN_EMAILS?: string
  GALLERY_DIAGNOSTICS_ENABLED?: string
  GALLERY_D1_RUNTIME_EXCEPTION_CAPTURE?: string
  GALLERY_ENVIRONMENT?: string
}

export function isGalleryRuntimeEnvironment(value: unknown): value is 'preview-test' | 'production' {
  return value === 'preview-test' || value === 'production'
}
