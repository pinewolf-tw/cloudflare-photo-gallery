import type { GalleryPreviewEnv } from './_lib/env.ts'
import {
  evaluateGalleryMaintenanceGate,
  galleryMaintenanceResponse,
} from './_lib/galleryMaintenanceGate.ts'

export const onRequest: PagesFunction<GalleryPreviewEnv> = async (context) => {
  const response = galleryMaintenanceResponse(
    evaluateGalleryMaintenanceGate(context.request, context.env),
  )
  if (response) return response
  return context.next()
}
