import { GalleryAdminPendingPhotoRepository } from '../../../_lib/galleryAdminPendingPhotoRepository.ts'
import { createGalleryAdminPendingPhotosHandler } from '../../../_lib/galleryAdminPendingPhotosHandler.ts'
import type { GalleryPreviewEnv } from '../../../_lib/env.ts'

export const onRequest: PagesFunction<GalleryPreviewEnv> = async ({ request, env }) => {
  const handler = createGalleryAdminPendingPhotosHandler({
    environment: env,
    repository: new GalleryAdminPendingPhotoRepository(env.GALLERY_DB),
  })
  return handler(request)
}
