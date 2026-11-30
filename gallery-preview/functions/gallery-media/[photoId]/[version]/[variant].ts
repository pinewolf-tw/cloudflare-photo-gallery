import type { GalleryPreviewEnv } from '../../../_lib/env.ts'
import { createGalleryPublicPhotoMediaHandler } from '../../../_lib/galleryPublicPhotoMediaHandler.ts'
import { createGalleryPreviewService } from '../../../_lib/galleryServiceFactory.ts'

export const onRequest: PagesFunction<GalleryPreviewEnv> = async ({ request, env }) => {
  const handler = createGalleryPublicPhotoMediaHandler({
    createService: () => createGalleryPreviewService(env),
  })
  return handler(request)
}
