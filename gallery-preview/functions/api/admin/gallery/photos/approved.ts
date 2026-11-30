import { GalleryAdminApprovedPhotoRepository } from '../../../../_lib/galleryAdminApprovedPhotoRepository.ts'
import { createGalleryAdminApprovedPhotosHandler } from '../../../../_lib/galleryAdminApprovedPhotosHandler.ts'
import type { GalleryPreviewEnv } from '../../../../_lib/env.ts'

export const onRequest: PagesFunction<GalleryPreviewEnv> = async ({ request, env }) => {
  const handler = createGalleryAdminApprovedPhotosHandler({
    environment: env,
    createRepository: () => new GalleryAdminApprovedPhotoRepository(env.GALLERY_DB),
  })
  return handler(request)
}
