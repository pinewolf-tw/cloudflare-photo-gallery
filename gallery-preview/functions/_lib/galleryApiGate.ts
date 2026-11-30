export interface GalleryAnonymousApiEnvironment {
  GALLERY_ENVIRONMENT?: unknown
  GALLERY_ANONYMOUS_UPLOAD_ENABLED?: unknown
}

export type GalleryApiGateResult =
  | { allowed: true }
  | { allowed: false; code: 'GALLERY_UPLOAD_DISABLED' }

const ALLOWED: GalleryApiGateResult = Object.freeze({ allowed: true })
const DENIED: GalleryApiGateResult = Object.freeze({
  allowed: false,
  code: 'GALLERY_UPLOAD_DISABLED',
})

export function evaluateGalleryAnonymousApiGate(
  env: Readonly<GalleryAnonymousApiEnvironment> | null | undefined,
): GalleryApiGateResult {
  if (!env
    || !isGalleryRuntimeEnvironment(env.GALLERY_ENVIRONMENT)
    || env.GALLERY_ANONYMOUS_UPLOAD_ENABLED !== 'true') {
    return DENIED
  }
  return ALLOWED
}
import { isGalleryRuntimeEnvironment } from './env.ts'
