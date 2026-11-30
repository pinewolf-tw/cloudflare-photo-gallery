import { createGalleryAdminPreviewCompositionRoot } from '../../../../../../_lib/galleryAdminPreviewCompositionRoot.ts'
import { createGalleryAdminPreviewGenerationHandler } from '../../../../../../_lib/galleryAdminPreviewGenerationHandler.ts'
import type { GalleryPreviewEnv } from '../../../../../../_lib/env.ts'
import {
  createGalleryAdminPreviewD1RuntimeExceptionReporter,
} from '../../../../../../_lib/galleryAdminPreviewD1RuntimeDiagnostics.ts'

export const onRequest: PagesFunction<GalleryPreviewEnv> = async ({ request, env }) => {
  const handler = createGalleryAdminPreviewGenerationHandler({
    environment: env,
    createGenerationService: (reportDiagnostic) => {
      const reportInitializeRunException = createGalleryAdminPreviewD1RuntimeExceptionReporter(
        env,
        (record) => console.error(record),
      )
      return createGalleryAdminPreviewCompositionRoot({
        database: env.GALLERY_DB,
        previewBucket: env.GALLERY_BUCKET,
        imageWorkerFetcher: env.GALLERY_IMAGE_PROCESSOR,
        now: () => new Date().toISOString(),
        nextRequestId: () => `request_${crypto.randomUUID()}`,
        createAttemptId: () => `attempt_${crypto.randomUUID()}`,
        reportDiagnostic,
        reportInitializeRunException,
        enablePrePublicationFailureTransition: env.GALLERY_ENVIRONMENT === 'preview-test',
      })
    },
  })
  return handler(request)
}
