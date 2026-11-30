import { useEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import { GalleryAdminThumbnail } from './GalleryAdminThumbnail'

const PATH = '/api/admin/gallery/lifecycle'
const BUTTON = 'min-h-11 border border-white/20 px-3 text-sm text-cream disabled:opacity-50'
type State = 'hidden' | 'rejected'
type Action = { photo: Photo; name: 'republish' | 'restore' | 'delete' }
interface Photo {
  photoId: string
  photographerName: string
  takenDate: string
  stadium: string | null
  purgeAfter: string | null
  revision: number
  cleanupBlocked?: 0 | 1
}

export function GalleryRetention({ deadline }: { deadline: string }) {
  const { t, locale } = useI18n()
  const days = Math.ceil((Date.parse(deadline) - Date.now()) / 86_400_000)
  if (!Number.isFinite(days)) return null
  return <time className="block text-sm text-amber-200" dateTime={deadline}>
    {days > 0 ? <>{t.galleryLifecycle.remaining} {days} · {new Date(deadline).toLocaleString(locale)}</> : t.galleryLifecycle.due}
  </time>
}

export function GalleryLifecycleList({ status }: { status: State }) {
  const { t: { galleryLifecycle: t } } = useI18n()
  const [photos, setPhotos] = useState<Photo[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<string | null>(null)
  const [busy, setBusy] = useState(true)
  const [notice, setNotice] = useState<keyof typeof t | null>(null)
  const [unconfirmed, setUnconfirmed] = useState<Action | null>(null)
  const pending = useRef<AbortController | null>(null)

  async function request(cursor: string | null, action?: Action, checkOnly = false) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    setNotice(null)
    try {
      if (action) {
        setConfirm(null)
        setUnconfirmed(action)
        let accepted = false
        if (!checkOnly) {
          try {
            const response = await fetch(PATH, {method:'POST',credentials:'same-origin',signal:controller.signal,
              headers:{'x-gallery-lifecycle':action.name,'x-gallery-photo-id':action.photo.photoId,
                'x-gallery-photo-revision':String(action.photo.revision)}})
            const body = await response.json().catch(() => null)
            accepted = response.status === (action.name === 'delete' ? 202 : 200) && body?.data?.accepted === true
          } catch {
            if (controller.signal.aborted) return
          }
        }
        if (!accepted) {
          const response = await fetch(PATH+'?state='+encodeURIComponent(action.photo.photoId),{
            credentials:'same-origin',signal:controller.signal,
          })
          if (!response.ok) throw Error('Lifecycle status unavailable')
          const {data} = await response.json()
          if (!Number.isSafeInteger(data?.revision) || data.revision < action.photo.revision
              || !['pending','approved','hidden','rejected','deleting','deleted','processing_failed'].includes(data.status)) {
            throw Error('Unknown lifecycle status')
          }
          accepted = data.revision > action.photo.revision && (
            action.name === 'restore' ? data.status === 'pending' :
            action.name === 'republish' ? data.status === 'approved' :
            data.status === 'deleting' || data.status === 'deleted'
          )
          if (accepted && data.status === 'deleted') setNotice('deleted')
        }
        if (accepted) {
          setUnconfirmed(null)
          setPhotos((current) => current.filter((photo) => photo.photoId !== action.photo.photoId))
          setNotice((current) => current ?? (action.name === 'delete' ? 'queued' : action.name === 'restore' ? 'restored' : 'republished'))
          return
        }
      }
      const params = new URLSearchParams({status})
      if (cursor) params.set('cursor',cursor)
      const response = await fetch(PATH+'?'+params,{credentials:'same-origin',signal:controller.signal})
      if (!response.ok) throw Error('Lifecycle list rejected')
      const {data} = await response.json() as {data:{photos:Photo[];nextCursor:string|null}}
      setPhotos((current) => cursor ? [...current,...data.photos] : data.photos)
      setCursor(data.nextCursor)
      setUnconfirmed(null)
      if (action) setNotice('reloaded')
    } catch {
      if (!controller.signal.aborted) setNotice(action ? 'unconfirmed' : 'failure')
    } finally {
      if (pending.current === controller) pending.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  useEffect(() => {
    void request(null)
    return () => {
      pending.current?.abort()
      pending.current = null
    }
    // GalleryLifecycleList remounts when its status changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return <div className="space-y-4">
    {notice && <p role="status">{t[notice]}</p>}
    {!busy && photos.length === 0 && <p>{t.empty}</p>}
    <ul className="grid gap-4 lg:grid-cols-2">
      {photos.map((photo) => <li key={photo.photoId} className="space-y-3 border border-white/15 bg-navy-950/55 p-4">
        <p className="text-cream">© {photo.photographerName}</p>
        <p className="text-sm text-cream/65">{photo.takenDate} {photo.stadium}</p>
        {status === 'rejected' && photo.purgeAfter && <GalleryRetention deadline={photo.purgeAfter} />}
        {photo.cleanupBlocked === 1 && <p className="text-sm text-amber-200">{t.cleanupBlocked}</p>}
        <GalleryAdminThumbnail photoId={photo.photoId} src={PATH+'?preview='+encodeURIComponent(photo.photoId)} />
        <div className="flex flex-wrap gap-2">
          <button type="button" className={BUTTON} disabled={busy || unconfirmed !== null || confirm !== null || photo.cleanupBlocked === 1}
            onClick={() => void request(null,{photo,name:status==='hidden'?'republish':'restore'})}>
            {status === 'hidden' ? t.republish : t.restore}
          </button>
          <button type="button" className={BUTTON} disabled={busy || unconfirmed !== null || confirm !== null || photo.cleanupBlocked === 1} onClick={() => setConfirm(photo.photoId)}>{t.delete}</button>
        </div>
        {confirm === photo.photoId && <div role="group" aria-label={t.confirm} className="space-y-2 border border-red-400/50 p-3">
          <p className="text-red-200">{t.warning}</p>
          <button type="button" className={BUTTON} disabled={busy} onClick={() => void request(null,{photo,name:'delete'})}>{t.confirm}</button>
          <button type="button" className={BUTTON} disabled={busy} onClick={() => setConfirm(null)}>{t.cancel}</button>
        </div>}
      </li>)}
    </ul>
    {cursor !== null && <button type="button" className={BUTTON} disabled={busy || unconfirmed !== null} onClick={() => void request(cursor)}>{t.more}</button>}
    {unconfirmed && <button type="button" className={BUTTON} disabled={busy} onClick={() => void request(null,unconfirmed,true)}>{t.checkState}</button>}
    {notice === 'failure' && !confirm && <button type="button" className={BUTTON} disabled={busy} onClick={() => void request(null)}>{t.refresh}</button>}
  </div>
}
