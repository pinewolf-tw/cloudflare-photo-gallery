import type { GalleryPreviewEnv } from '../../../_lib/env.ts'
import { authenticateGalleryAdmin } from '../../../_lib/galleryAdminAccess.ts'
import { GALLERY_ADMIN_PREVIEW_MAX_BYTES, isCanonicalGalleryPhotoId } from '../../../_lib/galleryAdminPreviewModel.ts'
import { stripGalleryWebPMetadata } from '../../../_lib/galleryWebPMetadata.ts'
import { galleryJsonError, galleryJsonSuccess } from '../../../_lib/galleryHttp.ts'
import { changeGalleryLifecycle, NO_PUBLISHER } from '../../../_lib/galleryPhotoLifecycle.ts'
import { GalleryD1Repository } from '../../../../../functions/_lib/galleryD1Repository.ts'
import { isSafeWebPDerivative, selectSimpleV1PublicDerivativeKey } from '../../../../../src/gallery/service.ts'

export const onRequest: PagesFunction<GalleryPreviewEnv> = async ({request,env}) => {
  const auth = await authenticateGalleryAdmin(request, env)
  if (!auth.ok) return auth.response
  const url = new URL(request.url)
  try {
    if (request.method === 'POST') {
      if (request.headers.get('origin') !== url.origin || url.search) return galleryJsonError('INVALID_REQUEST', {status:403})
      const action = request.headers.get('x-gallery-lifecycle')
      const id = request.headers.get('x-gallery-photo-id')
      const rawRevision = request.headers.get('x-gallery-photo-revision')
      const revision = Number(rawRevision)
      if (!id || !isCanonicalGalleryPhotoId(id) || !rawRevision || !/^(0|[1-9]\d*)$/u.test(rawRevision) || !Number.isSafeInteger(revision)
        || (action !== 'delete' && action !== 'republish' && action !== 'restore')) {
        return galleryJsonError('INVALID_REQUEST', {status:400})
      }
      const result = await changeGalleryLifecycle(env.GALLERY_DB,env.GALLERY_BUCKET,id,action,auth.identity.email,revision)
      return result === 'conflict' ? galleryJsonError('INVALID_REQUEST',{status:409})
        : galleryJsonSuccess({accepted:true},{status:action === 'delete' ? 202 : 200})
    }
    if (request.method !== 'GET') return galleryJsonError('METHOD_NOT_ALLOWED',{status:405})
    const stateId = url.searchParams.get('state')
    if (stateId !== null) {
      if (!isCanonicalGalleryPhotoId(stateId) || url.searchParams.size !== 1) return galleryJsonError('INVALID_REQUEST',{status:400})
      const photo = await env.GALLERY_DB.prepare('SELECT status,revision FROM gallery_photos WHERE id=?')
        .bind(stateId).first<{status:string;revision:number}>()
      return photo ? galleryJsonSuccess(photo) : galleryJsonError('INVALID_REQUEST',{status:404})
    }
    const id = url.searchParams.get('preview')
    if (id !== null) {
      if (!isCanonicalGalleryPhotoId(id) || url.searchParams.size !== 1 || request.headers.has('range')) {
        return galleryJsonError('INVALID_REQUEST',{status:400})
      }
      const before = await readPreview(env.GALLERY_DB,id)
      if (!before) return galleryJsonError('INVALID_REQUEST',{status:404})
      const obj = await env.GALLERY_BUCKET.get(before.key)
      if (!obj || obj.size > GALLERY_ADMIN_PREVIEW_MAX_BYTES) return galleryJsonError('INTERNAL_ERROR',{status:503})
      const bytes = await obj.arrayBuffer()
      const after = await readPreview(env.GALLERY_DB,id)
      if (!after || after.key !== before.key || after.revision !== before.revision) return galleryJsonError('INVALID_REQUEST',{status:404})
      if (!isSafeWebPDerivative(bytes,'thumbnail') || stripGalleryWebPMetadata(bytes) !== bytes) return galleryJsonError('INTERNAL_ERROR',{status:503})
      return new Response(bytes,{headers:{'content-type':'image/webp','cache-control':'private, no-store',
        'x-content-type-options':'nosniff','content-security-policy':'sandbox'}})
    }
    const status = url.searchParams.get('status')
    const cursor = url.searchParams.get('cursor')
    if ((status !== 'hidden' && status !== 'rejected') || (cursor !== null && !isCanonicalGalleryPhotoId(cursor))
      || url.searchParams.size !== (cursor === null ? 1 : 2)) return galleryJsonError('INVALID_REQUEST',{status:400})
    const {results} = await env.GALLERY_DB.prepare(`SELECT id AS photoId,photographer_name AS photographerName,
      taken_date AS takenDate,stadium,purge_after AS purgeAfter,revision,NOT (${NO_PUBLISHER}) AS cleanupBlocked FROM gallery_photos
      WHERE status=? AND (? IS NULL OR id>?) ORDER BY id LIMIT 21`).bind(status,cursor,cursor).all<{photoId:string}>()
    const photos = results.slice(0,20)
    return galleryJsonSuccess({photos,nextCursor:results.length>20 ? photos[19].photoId : null})
  } catch {
    return galleryJsonError('INTERNAL_ERROR',{status:503})
  }
}

async function readPreview(db: D1Database,id: string) {
  const photo = await new GalleryD1Repository(db).getPhoto(id)
  if (!photo || !['hidden','rejected'].includes(photo.status)) return null
  if (photo.status === 'hidden') {
    const key=selectSimpleV1PublicDerivativeKey({...photo,status:'approved'},id,photo.activeVersion,'thumbnail')
    if (key) return {key,revision:photo.revision}
  }
  const record=await db.prepare(`SELECT d.object_key,d.version,d.attempt_id FROM gallery_admin_preview_derivatives d
    JOIN gallery_admin_preview_attempts a ON a.photo_id=d.photo_id AND a.version=d.version AND a.attempt_id=d.attempt_id
    WHERE d.photo_id=? AND d.status='READY' AND a.attempt_status='READY' AND a.put_outcome='STORED'
    AND d.source_sha256=? AND a.source_sha256=d.source_sha256 AND d.object_key=a.exact_object_key`)
    .bind(id,photo.originalSha256).first<{object_key:string;version:number;attempt_id:string}>()
  if (!record || !/^attempt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(record.attempt_id)
    || !Number.isSafeInteger(record.version) || record.version<1
    || record.object_key!==`admin-preview/${id}/v${record.version}/${record.attempt_id}/preview.webp`) return null
  return {key:record.object_key,revision:photo.revision}
}
