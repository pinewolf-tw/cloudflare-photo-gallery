import { createGalleryAdminRejectPhotoHandler } from '../../../../../_lib/galleryAdminRejectPhotoHandler.ts'
import type { GalleryPreviewEnv } from '../../../../../_lib/env.ts'
import { createGalleryPreviewService } from '../../../../../_lib/galleryServiceFactory.ts'

export const onRequest: PagesFunction<GalleryPreviewEnv> = async ({ request, env }) => {
  const handler = createGalleryAdminRejectPhotoHandler({
    environment: env,
    createService: () => createGalleryPreviewService(env),
  })
  return handler(request)
}
