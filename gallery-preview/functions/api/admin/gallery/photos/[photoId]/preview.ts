import { createGalleryAdminPendingPhotoPreviewHandler } from '../../../../../_lib/galleryAdminPendingPhotoPreviewHandler.ts'
import { GalleryAdminPreviewRepository } from '../../../../../_lib/galleryAdminPreviewRepository.ts'
import type { GalleryPreviewEnv } from '../../../../../_lib/env.ts'
import { GalleryR2Storage } from '../../../../../_lib/galleryR2Storage.ts'

export const onRequest: PagesFunction<GalleryPreviewEnv> = async ({ request, env }) => {
  const handler = createGalleryAdminPendingPhotoPreviewHandler({
    environment: env,
    createRepository: () => new GalleryAdminPreviewRepository(env.GALLERY_DB),
    createStorage: () => new GalleryR2Storage(env.GALLERY_BUCKET),
  })
  return handler(request)
}
