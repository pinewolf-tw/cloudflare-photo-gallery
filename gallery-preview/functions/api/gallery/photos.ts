import type { GalleryPreviewEnv } from '../../_lib/env.ts'
import { createGalleryPublicPhotosHandler } from '../../_lib/galleryPublicPhotosHandler.ts'
import { assertGalleryPreviewBindings, createGalleryPreviewService } from '../../_lib/galleryServiceFactory.ts'
import { parseGalleryBrowse, readGalleryBrowse } from '../../_lib/galleryPublicBrowse.ts'
import { galleryJsonError } from '../../_lib/galleryHttp.ts'

export const onRequest: PagesFunction<GalleryPreviewEnv> = async ({ request, env }) => {
  const url = new URL(request.url)
  if (url.searchParams.has('view')) {
    if (request.method !== 'GET') return galleryJsonError('METHOD_NOT_ALLOWED', { status: 405 })
    const browse = parseGalleryBrowse(url.searchParams)
    if (url.pathname !== '/api/gallery/photos' || browse === null) {
      return galleryJsonError('INVALID_REQUEST', { status: 400 })
    }
    try {
      assertGalleryPreviewBindings(env)
      return Response.json(await readGalleryBrowse(env.GALLERY_DB, browse), {
        headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
      })
    } catch {
      return galleryJsonError('INTERNAL_ERROR', { status: 503 })
    }
  }
  const handler = createGalleryPublicPhotosHandler({
    createService: () => createGalleryPreviewService(env),
  })
  return handler(request)
}
