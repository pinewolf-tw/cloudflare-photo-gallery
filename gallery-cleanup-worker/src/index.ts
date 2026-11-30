import { runGalleryPhotoCleanup } from '../../gallery-preview/functions/_lib/galleryPhotoLifecycle.ts'

interface Env {
  GALLERY_DB: D1Database
  GALLERY_BUCKET: R2Bucket
  GALLERY_ENVIRONMENT: string
  GALLERY_CLEANUP_ENABLED: string
  GALLERY_CLEANUP_TARGET_ID?: string
}

export function createCleanupWorker(environment: 'preview-test' | 'production') {
  return {
    async scheduled(_controller: ScheduledController, env: Env) {
      if (env.GALLERY_ENVIRONMENT !== environment || env.GALLERY_CLEANUP_ENABLED !== 'true') return
      if (!(await verifyCleanupTarget(env))) {
        console.warn('Gallery cleanup skipped: target identity could not be verified')
        return
      }
      const summary = await runGalleryPhotoCleanup(env.GALLERY_DB, env.GALLERY_BUCKET)
      console.log('Gallery cleanup', summary)
    },
  }
}

const TARGET_MARKER_KEY = 'gallery-system/cleanup-target'

async function verifyCleanupTarget(env: Env): Promise<boolean> {
  const target = env.GALLERY_CLEANUP_TARGET_ID
  if (typeof target !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(target)) {
    return false
  }

  try {
    const record = await env.GALLERY_DB.prepare(
      'SELECT target_id FROM gallery_cleanup_target WHERE singleton = 1',
    ).first<{ target_id: string }>()
    if (record?.target_id !== target) return false
    const marker = await env.GALLERY_BUCKET.get(TARGET_MARKER_KEY)
    return marker?.size === target.length && await marker.text() === target
  } catch {
    return false
  }
}

export default createCleanupWorker('preview-test')
