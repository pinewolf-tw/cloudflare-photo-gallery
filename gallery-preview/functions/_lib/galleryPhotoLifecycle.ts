import { GalleryD1Repository } from '../../../functions/_lib/galleryD1Repository.ts'
import { isSafeWebPDerivative, selectSimpleV1PublicDerivativeKey } from '../../../src/gallery/service.ts'
import { isCanonicalGalleryPhotoId } from './galleryAdminPreviewModel.ts'
import { stripGalleryWebPMetadata } from './galleryWebPMetadata.ts'

export type LifecycleAction = 'republish' | 'restore' | 'delete'
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const LEASE_MS = 10 * 60_000
const BATCH_SIZE = 3
// A live publisher or an unresolved write must not race deletion.
export const NO_PUBLISHER = `(processing_attempt_id IS NULL OR processing_error_code IS NOT NULL) AND NOT EXISTS (
  SELECT 1 FROM gallery_admin_preview_attempts a WHERE a.photo_id = gallery_photos.id
  AND (a.attempt_status = 'PROCESSING' OR a.put_outcome = 'AMBIGUOUS')
)`

export async function changeGalleryLifecycle(db: D1Database, bucket: R2Bucket, id: string, action: LifecycleAction, actor: string, revision: number) {
  const repository = new GalleryD1Repository(db)
  const photo = await repository.getPhoto(id)
  if (!photo) return 'conflict'
  if (action === 'delete' && (photo.status === 'deleting' || photo.status === 'deleted')) return 'accepted'
  if (photo.revision !== revision) return 'conflict'
  const now = new Date().toISOString()
  if (action === 'republish') {
    if (photo.status !== 'hidden') return 'conflict'
    for (const variant of ['display', 'thumbnail'] as const) {
      const key = selectSimpleV1PublicDerivativeKey({ ...photo, status: 'approved' }, id, photo.activeVersion, variant)
      if (!key) return 'conflict'
      const object = await bucket.get(key)
      if (!object || object.size > (variant === 'display' ? 20 : 4) * 1024 * 1024) return 'conflict'
      const bytes = await object.arrayBuffer()
      if (!isSafeWebPDerivative(bytes, variant) || stripGalleryWebPMetadata(bytes) !== bytes) return 'conflict'
    }
  } else if (action === 'restore' ? photo.status !== 'rejected' : !['hidden', 'rejected'].includes(photo.status)) {
    return 'conflict'
  }
  const mutationId = crypto.randomUUID()
  const target = action === 'republish' ? 'approved' : action === 'restore' ? 'pending' : 'deleting'
  const changed = db.prepare(`UPDATE gallery_photos SET status=?, purge_after=NULL, hidden_at=NULL,
      rejected_at=NULL, rejection_reason=NULL, deleting_at=?, updated_at=?, revision=revision+1, last_mutation_id=?
    WHERE id=? AND status=? AND revision=? AND ${NO_PUBLISHER}`)
    .bind(target, target === 'deleting' ? now : null, now, mutationId, id, photo.status, photo.revision)
  const auditId = crypto.randomUUID()
  const statements = [changed, db.prepare(`INSERT INTO gallery_audit_log
    (id,actor_type,actor_id,action,submission_id,photo_id,created_at)
    SELECT ?, 'admin', ?, ?, submission_id,id,? FROM gallery_photos WHERE id=? AND last_mutation_id=?`)
    .bind(auditId, actor, 'photo.' + action, now, id, mutationId)]
  if (action === 'delete') statements.push(db.prepare(`INSERT INTO gallery_photo_cleanup(photo_id)
    SELECT id FROM gallery_photos WHERE id=? AND last_mutation_id=? AND status='deleting'`).bind(id, mutationId))
  // The audit insert is guarded by this mutation's ID. Reading it in the same
  // batch confirms the transition independently of trigger side effects.
  statements.push(db.prepare('SELECT id FROM gallery_audit_log WHERE id=? AND photo_id=?').bind(auditId,id))
  const results = await db.batch<{id:string}>(statements)
  return results.at(-1)?.results[0]?.id === auditId ? 'accepted' : 'conflict'
}

export async function runGalleryPhotoCleanup(db: D1Database, bucket: R2Bucket, clock = () => new Date()) {
  const now = clock().toISOString()
  const { results } = await db.prepare(`SELECT gallery_photos.id FROM gallery_photos LEFT JOIN gallery_photo_cleanup c ON gallery_photos.id=c.photo_id
    WHERE ((status IN ('pending','rejected') AND purge_after <= ?)
       OR (status='deleting' AND c.photo_id IS NOT NULL AND (c.lease_until IS NULL OR c.lease_until <= ?)))
       AND ${NO_PUBLISHER}
    ORDER BY coalesce(c.retry_after,0), coalesce(purge_after,deleting_at),gallery_photos.id LIMIT ?`).bind(now, clock().getTime(), BATCH_SIZE).all<{id: string}>()
  const report = { completed: 0, deferred: 0 }
  for (const { id } of results) {
    if (!isCanonicalGalleryPhotoId(id)) { report.deferred++; continue }
    const owner = crypto.randomUUID()
    const instant = clock()
    const iso = instant.toISOString()
    const mutation = crypto.randomUUID()
    // Recheck both status and deadline in the same write that marks deleting.
    await db.batch([
      db.prepare(`UPDATE gallery_photos SET status='deleting', deleting_at=?, updated_at=?,
        revision=revision+1,last_mutation_id=? WHERE id=? AND status IN ('pending','rejected')
        AND purge_after <= ? AND ${NO_PUBLISHER}`).bind(iso,iso,mutation,id,iso),
      db.prepare(`INSERT INTO gallery_photo_cleanup(photo_id)
        SELECT id FROM gallery_photos WHERE id=? AND last_mutation_id=? AND status='deleting'`).bind(id,mutation),
      db.prepare(`INSERT INTO gallery_audit_log(id,actor_type,action,submission_id,photo_id,created_at)
        SELECT ?, 'system','photo.expiry_delete',submission_id,id,? FROM gallery_photos WHERE id=? AND last_mutation_id=?`)
        .bind(crypto.randomUUID(),iso,id,mutation),
    ])
    const claimed = await db.prepare(`UPDATE gallery_photo_cleanup SET owner=?, lease_until=?
      WHERE photo_id=? AND (lease_until IS NULL OR lease_until <= ?)
      AND EXISTS (SELECT 1 FROM gallery_photos WHERE id=? AND status='deleting' AND ${NO_PUBLISHER})`)
      .bind(owner, instant.getTime()+LEASE_MS, id, instant.getTime(),id).run()
    if (claimed.meta.changes !== 1) { report.deferred++; continue }
    try {
      await purgeGalleryObjects(db,bucket,id,owner,clock)
      await finishGalleryCleanup(db,id,owner,clock)
      report.completed++
    } catch {
      report.deferred++
    } finally {
      await db.prepare('UPDATE gallery_photo_cleanup SET owner=NULL,lease_until=NULL,retry_after=? WHERE photo_id=? AND owner=?')
        .bind(clock().getTime(),id,owner).run()
    }
  }
  return report
}

async function purgeGalleryObjects(db: D1Database, bucket: R2Bucket, id: string, owner: string, clock: () => Date) {
  const photo = await db.prepare(`SELECT submission_id,original_object_key,active_display_object_key,active_thumbnail_object_key
    FROM gallery_photos WHERE id=? AND status='deleting' AND ${NO_PUBLISHER}`).bind(id)
    .first<{submission_id:string;original_object_key:string;active_display_object_key:string|null;active_thumbnail_object_key:string|null}>()
  if (!photo || !new RegExp(`^submission_${UUID}$`, 'u').test(photo.submission_id)) throw Error('Unverified cleanup identity')
  const originals = `originals/${photo.submission_id}/${id}/`
  const derived = `derived/${id}/`
  const previews = `admin-preview/${id}/`
  const original = new RegExp(`^${originals}object_${UUID}$`, 'u')
  const derivative = new RegExp(`^${derived}v[1-9][0-9]*/attempt_${UUID}/(?:display|thumbnail)\\.webp$`, 'u')
  const preview = new RegExp(`^${previews}v[1-9][0-9]*/attempt_${UUID}/preview\\.webp$`, 'u')
  const attempts = await db.prepare('SELECT exact_object_key FROM gallery_admin_preview_attempts WHERE photo_id=?').bind(id).all<{exact_object_key:string}>()
  const keys = new Set<string>()
  if (!original.test(photo.original_object_key)) throw Error('Invalid original key')
  for (const key of [photo.active_display_object_key,photo.active_thumbnail_object_key]) {
    if (key === null) continue
    if (!derivative.test(key)) throw Error('Invalid derivative key')
  }
  for (const row of attempts.results) {
    if (!preview.test(row.exact_object_key)) throw Error('Invalid preview key')
  }
  for (const [prefix, valid] of [[originals,original],[derived,derivative],[previews,preview]] as const) {
    // A large history is drained over multiple runs. Each run removes only
    // verified keys; a nonempty namespace prevents the D1 tombstone.
    const page = await bucket.list({prefix,limit:250})
    for (const {key} of page.objects) {
      if (!valid.test(key)) throw Error('Unexpected key in photo namespace')
      keys.add(key)
    }
  }
  const now = clock().getTime()
  const renewed = await db.prepare(`UPDATE gallery_photo_cleanup SET lease_until=? WHERE photo_id=? AND owner=? AND lease_until>?
    AND EXISTS (SELECT 1 FROM gallery_photos WHERE id=? AND status='deleting' AND ${NO_PUBLISHER})`)
    .bind(now+LEASE_MS,id,owner,now,id).run()
  if (renewed.meta.changes !== 1) throw Error('Cleanup lease expired')
  if (keys.size > 0) await bucket.delete([...keys].slice(0, 500))
  // R2 listing is strongly consistent. Remnants are handled on the next run.
  for (const prefix of [originals,derived,previews]) {
    if ((await bucket.list({prefix,limit:1})).objects.length) throw Error('Cleanup unfinished')
  }
}

async function finishGalleryCleanup(db: D1Database, id: string, owner: string, clock: () => Date) {
  const date = clock()
  const guard = 'EXISTS (SELECT 1 FROM gallery_photo_cleanup WHERE photo_id=? AND owner=? AND lease_until>?)'
  const args = [id,owner,date.getTime()]
  const iso = date.toISOString()
  const mutation = crypto.randomUUID()
  const emptiedSubmission = `SELECT p.submission_id FROM gallery_photos p WHERE p.id=? AND p.last_mutation_id=?
    AND NOT EXISTS (SELECT 1 FROM gallery_photos live WHERE live.submission_id=p.submission_id AND live.status!='deleted')`
  const result = await db.batch([
    db.prepare(`DELETE FROM gallery_admin_preview_derivatives WHERE photo_id=? AND ${guard}`).bind(id,...args),
    db.prepare(`DELETE FROM gallery_admin_preview_attempts WHERE photo_id=? AND ${guard}`).bind(id,...args),
    db.prepare(`DELETE FROM gallery_reports WHERE photo_id=? AND ${guard}`).bind(id,...args),
    db.prepare(`UPDATE gallery_audit_log SET details_json='{}',request_id=NULL,idempotency_key=NULL
      WHERE photo_id=? AND ${guard}`).bind(id,...args),
    db.prepare(`UPDATE gallery_photos SET status='deleted', deleted_at=?, updated_at=?, revision=revision+1,
      last_mutation_id=?, taken_date='1970-01-01', photographer_name='[deleted]', pending_photographer_name=NULL,
      description=NULL,stadium=NULL,original_object_key='deleted/'||id,original_sha256=?,original_bytes=1,original_mime_type='image/webp',
      original_width=1,original_height=1,original_orientation=1,upload_idempotency_key='deleted/'||id,upload_request_hash=NULL,
      active_version=0,active_display_object_key=NULL,active_thumbnail_object_key=NULL,published_at=NULL,reviewer_id=NULL,
      reviewed_at=NULL,purge_after=NULL,rejected_at=NULL,rejection_reason=NULL,hidden_at=NULL,
      processing_version=NULL,processing_attempt_id=NULL,processing_started_at=NULL,processing_error_code=NULL
      WHERE id=? AND status='deleting' AND ${guard}`).bind(iso,iso,mutation,'0'.repeat(64),id,...args),
    db.prepare(`INSERT INTO gallery_audit_log(id,actor_type,action,submission_id,photo_id,created_at)
      SELECT ?, 'system','photo.deleted',submission_id,id,? FROM gallery_photos WHERE id=? AND last_mutation_id=?`)
      .bind(crypto.randomUUID(),iso,id,mutation),
    db.prepare(`UPDATE gallery_submissions SET uploader_nickname=NULL,upload_token_hash=CASE WHEN source='fan' THEN 'deleted/'||id ELSE NULL END,
      client_fingerprint=NULL WHERE id=(${emptiedSubmission})`).bind(id,mutation),
    db.prepare(`UPDATE gallery_submission_events SET client_fingerprint=NULL,content_hash=NULL,request_id=NULL
      WHERE submission_id=(${emptiedSubmission})`).bind(id,mutation),
    db.prepare(`UPDATE gallery_audit_log SET details_json='{}',request_id=NULL,idempotency_key=NULL
      WHERE photo_id IS NULL AND submission_id=(${emptiedSubmission})`).bind(id,mutation),
    db.prepare(`DELETE FROM gallery_photo_cleanup WHERE photo_id=? AND owner=? AND EXISTS
      (SELECT 1 FROM gallery_photos WHERE id=? AND last_mutation_id=?)`).bind(id,owner,id,mutation),
  ])
  if (result[4].meta.changes !== 1) throw Error('Cleanup finalization conflicted')
}
