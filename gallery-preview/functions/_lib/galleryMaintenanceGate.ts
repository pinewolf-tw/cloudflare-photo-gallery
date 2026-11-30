import type { GalleryPreviewEnv } from './env.ts'
import { galleryJsonError } from './galleryHttp.ts'

const PREVIEW_ENVIRONMENT = 'preview-test'
const READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export type GalleryMaintenanceDecision =
  | 'NOT_APPLICABLE'
  | 'ALLOW'
  | 'MAINTENANCE'
  | 'INVALID_CONFIGURATION'

export function evaluateGalleryMaintenanceGate(
  request: Request,
  environment: Readonly<Pick<GalleryPreviewEnv, 'GALLERY_ENVIRONMENT' | 'GALLERY_MAINTENANCE_ENABLED'>>,
): GalleryMaintenanceDecision {
  if (environment.GALLERY_ENVIRONMENT !== PREVIEW_ENVIRONMENT
    || !isGalleryFunctionPath(new URL(request.url).pathname)) {
    return 'NOT_APPLICABLE'
  }
  if (READ_ONLY_METHODS.has(request.method.toUpperCase())) return 'ALLOW'

  if (environment.GALLERY_MAINTENANCE_ENABLED === 'true') return 'MAINTENANCE'
  if (environment.GALLERY_MAINTENANCE_ENABLED === 'false') return 'ALLOW'
  return 'INVALID_CONFIGURATION'
}

export function galleryMaintenanceResponse(decision: GalleryMaintenanceDecision): Response | undefined {
  if (decision === 'MAINTENANCE') {
    return galleryJsonError('GALLERY_MAINTENANCE', { status: 503 })
  }
  if (decision === 'INVALID_CONFIGURATION') {
    return galleryJsonError('GALLERY_MAINTENANCE_CONFIGURATION_INVALID', { status: 503 })
  }
  return undefined
}

function isGalleryFunctionPath(pathname: string): boolean {
  return pathname === '/api/gallery'
    || pathname.startsWith('/api/gallery/')
    || pathname === '/api/admin/gallery'
    || pathname.startsWith('/api/admin/gallery/')
    || pathname === '/api/internal/gallery-diagnostics'
    || pathname === '/api/internal/gallery-diagnostics/'
    || pathname === '/gallery-media'
    || pathname.startsWith('/gallery-media/')
}
