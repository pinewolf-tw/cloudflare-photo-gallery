import { GalleryAdminProcessingFailedPhotoRepository } from '../../../../_lib/galleryAdminProcessingFailedPhotoRepository.ts'
import { createGalleryAdminProcessingFailedPhotosHandler } from '../../../../_lib/galleryAdminProcessingFailedPhotosHandler.ts'
import type { GalleryPreviewEnv } from '../../../../_lib/env.ts'

export const onRequest: PagesFunction<GalleryPreviewEnv> = async ({ request, env }) => {
  const handler = createGalleryAdminProcessingFailedPhotosHandler({
    environment: env,
    createRepository: () => new GalleryAdminProcessingFailedPhotoRepository(env.GALLERY_DB),
  })
  return handler(request)
}
