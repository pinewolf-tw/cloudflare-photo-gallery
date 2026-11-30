import { Check, RefreshCw, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { formatMessage, useI18n } from '../i18n'
import { GalleryAdminThumbnail } from './GalleryAdminThumbnail'
import { GalleryLifecycleList, GalleryRetention } from './GalleryLifecycleList'
import {
  fetchGalleryAdminApprovedPhotos,
  fetchGalleryAdminPendingPhotos,
  fetchGalleryAdminProcessingFailedPhotos,
  GalleryAdminApiError,
  generateGalleryAdminPreview,
  hideGalleryAdminPhoto,
  reviewGalleryAdminPhoto,
  type GalleryAdminApprovedPhoto,
  type GalleryAdminPendingPhoto,
  type GalleryAdminProcessingFailedPhoto,
} from '../gallery/adminApi.ts'
type GalleryAdminView = 'pending' | 'approved' | 'processing_failed' | 'hidden' | 'rejected'

export function GalleryAdmin() {
  const { t } = useI18n()
  const [view, setView] = useState<GalleryAdminView>('pending')
  const labels = { ...t.admin, hidden: t.galleryLifecycle.hidden, rejected: t.galleryLifecycle.rejected }
  const views: GalleryAdminView[] = ['pending', 'approved', 'processing_failed', 'hidden', 'rejected']
  return <section className="space-y-6">
    <h1 className="text-2xl font-semibold">{t.admin.title}</h1>
    <div role="tablist" aria-label={t.admin.title} className="grid grid-cols-2 gap-2 sm:grid-cols-5">
      {views.map((item) => <button key={item} type="button" role="tab" aria-selected={view === item}
        onClick={() => setView(item)} className={'min-h-11 border px-3 ' + (view === item ? 'border-gold-500' : 'border-white/15')}>
        {labels[item]}
      </button>)}
    </div>
    {view === 'pending' ? <PendingGalleryReview /> : view === 'approved' ? <ApprovedGalleryList />
      : view === 'processing_failed' ? <ProcessingFailedGalleryList /> : <GalleryLifecycleList key={view} status={view} />}
  </section>
}

function ApprovedGalleryList() {
  const { t, locale } = useI18n()
  const [photos, setPhotos] = useState<readonly GalleryAdminApprovedPhoto[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [failedPage, setFailedPage] = useState<{ cursor: string | null, append: boolean } | null>(null)
  const [hidePhoto, setHidePhoto] = useState<GalleryAdminApprovedPhoto | null>(null)
  const [hideState, setHideState] = useState<'idle' | 'confirming' | 'submitting' | 'success' | 'refresh-failed' | 'state-changed' | 'outcome-unknown' | 'unauthorized' | 'invalid-response' | 'unexpected'>('idle')
  const controllerRef = useRef<AbortController | null>(null)
  const requestSequence = useRef(0)
  const loadedCursors = useRef(new Set<string>())
  const mountedRef = useRef(true)
  const hideInFlightRef = useRef(false)

  const loadPage = useCallback(async (cursor: string | null, append: boolean): Promise<boolean> => {
    const cursorKey = cursor ?? '__first_page__'
    if (append && loadedCursors.current.has(cursorKey)) return true
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    const sequence = ++requestSequence.current
    if (!append) loadedCursors.current.clear()
    setLoading(true)
    setFailedPage(null)
    try {
      const page = await fetchGalleryAdminApprovedPhotos({ limit: 20, cursor, signal: controller.signal })
      if (controller.signal.aborted || sequence !== requestSequence.current || !mountedRef.current) return false
      loadedCursors.current.add(cursorKey)
      setPhotos((current) => {
        if (!append) return page.photos
        const known = new Set(current.map((photo) => photo.photoId))
        return [...current, ...page.photos.filter((photo) => !known.has(photo.photoId))]
      })
      setNextCursor(page.nextCursor)
      return true
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return false
      if (sequence === requestSequence.current && mountedRef.current) setFailedPage({ cursor, append })
      return false
    } finally {
      if (!controller.signal.aborted && sequence === requestSequence.current && mountedRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadPage(null, false)
    return () => {
      mountedRef.current = false
      requestSequence.current += 1
      controllerRef.current?.abort()
    }
  }, [loadPage])

  const beginHide = (photo: GalleryAdminApprovedPhoto) => {
    if (hideInFlightRef.current) return
    setHidePhoto(photo)
    setHideState('confirming')
  }

  const cancelHide = () => {
    if (hideState !== 'confirming') return
    setHidePhoto(null)
    setHideState('idle')
  }

  const confirmHide = async () => {
    const photo = hidePhoto
    if (photo === null || hideState !== 'confirming' || hideInFlightRef.current) return
    hideInFlightRef.current = true
    setHideState('submitting')
    try {
      await hideGalleryAdminPhoto(photo.photoId)
      if (!mountedRef.current) return
      const refreshed = await loadPage(null, false)
      if (!mountedRef.current) return
      setHidePhoto(null)
      setHideState(refreshed ? 'success' : 'refresh-failed')
    } catch (cause) {
      if (!mountedRef.current) return
      if (cause instanceof DOMException && cause.name === 'AbortError') {
        setHideState('outcome-unknown')
      } else if (cause instanceof GalleryAdminApiError) {
        setHideState(cause.code === 'STATE_CHANGED' ? 'state-changed'
          : cause.code === 'OUTCOME_UNKNOWN' ? 'outcome-unknown'
            : cause.code === 'UNAUTHORIZED' ? 'unauthorized'
              : cause.code === 'INVALID_RESPONSE' ? 'invalid-response' : 'unexpected')
      } else {
        setHideState('unexpected')
      }
    } finally {
      hideInFlightRef.current = false
    }
  }

  const refreshAfterUnconfirmedHide = async () => {
    setHidePhoto(null)
    setHideState('idle')
    await loadPage(null, false)
  }

  if (loading && photos.length === 0) {
    return <p role="status" className="py-16 text-center text-cream/60">{t.ui.publishedLoading}</p>
  }
  if (failedPage && photos.length === 0) return (
    <div className="border border-red-400/30 bg-red-950/25 p-8 text-center text-red-100">
      <p>{t.ui.publishedLoadFailed}</p>
      <button type="button" onClick={() => void loadPage(failedPage.cursor, failedPage.append)} className="mt-4 min-h-11 border border-red-300/50 px-4">{t.ui.reload}</button>
    </div>
  )

  return (
    <div className="space-y-5">
      {hideState === 'success' && <p role="status" className="border border-emerald-300/30 bg-emerald-950/25 p-4 text-sm text-emerald-100">{t.ui.hiddenSuccess}</p>}
      {hideState === 'refresh-failed' && <p role="alert" className="border border-amber-300/30 bg-amber-950/25 p-4 text-sm text-amber-100">{t.ui.hiddenRefreshFailed}</p>}
      {hidePhoto !== null && hideState !== 'idle' && hideState !== 'success' && hideState !== 'refresh-failed' && (
        <section role="dialog" aria-modal="true" aria-labelledby="hide-photo-title" className="border border-red-300/35 bg-navy-950 p-4 sm:p-5">
          <h3 id="hide-photo-title" className="font-display text-xl font-bold text-cream">{t.ui.hideTitle}</h3>
          <div className="mt-4 grid gap-4 sm:grid-cols-[9rem_minmax(0,1fr)]">
            <img src={`/gallery-media/${hidePhoto.photoId}/${hidePhoto.activeVersion}/thumbnail`} alt={formatMessage(t.ui.hideThumbnail, hidePhoto.photographerName)} className="aspect-[4/3] w-full object-cover" />
            <div className="text-sm text-cream/75"><p>{t.ui.takenLabel}{hidePhoto.takenDate}</p><p className="mt-1">{t.ui.creditLabel}{hidePhoto.photographerName}</p><p className="mt-4 text-red-100">{t.ui.hideWarning}</p></div>
          </div>
          {hideState === 'state-changed' && <p role="alert" className="mt-4 text-sm text-amber-100">{t.ui.photoChanged}</p>}
          {hideState === 'outcome-unknown' && <p role="alert" className="mt-4 text-sm text-amber-100">{t.ui.hideUnknown}</p>}
          {hideState === 'unauthorized' && <p role="alert" className="mt-4 text-sm text-red-100">{t.ui.unauthorized}</p>}
          {hideState === 'invalid-response' && <p role="alert" className="mt-4 text-sm text-amber-100">{t.ui.hideInvalid}</p>}
          {hideState === 'unexpected' && <p role="alert" className="mt-4 text-sm text-amber-100">{t.ui.hideUnexpected}</p>}
          <div className="mt-5 flex flex-wrap justify-end gap-3">
            {hideState === 'confirming' && <button type="button" onClick={cancelHide} className="min-h-11 border border-white/20 px-4 text-sm text-cream/75">{t.ui.cancel}</button>}
            {hideState === 'confirming' && <button type="button" onClick={() => void confirmHide()} className="min-h-11 bg-red-500 px-4 text-sm font-medium text-white">{t.ui.confirmHide}</button>}
            {hideState === 'submitting' && <button type="button" disabled className="min-h-11 bg-red-500 px-4 text-sm font-medium text-white opacity-50">{t.ui.hidePending}</button>}
            {!['confirming', 'submitting'].includes(hideState) && <button type="button" onClick={() => void refreshAfterUnconfirmedHide()} className="min-h-11 border border-amber-300/50 px-4 text-sm text-amber-100">{t.ui.closeRefresh}</button>}
          </div>
        </section>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-cream/60">{formatMessage(t.ui.publishedCount, photos.length)}</p>
        <button type="button" disabled={loading} onClick={() => void loadPage(null, false)} className="inline-flex min-h-11 items-center gap-2 border border-white/20 px-4 text-sm text-cream/75 disabled:opacity-50"><RefreshCw size={16} className={loading ? 'animate-spin' : ''} />{t.ui.refresh}</button>
      </div>
      {failedPage && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 border border-red-400/30 bg-red-950/25 p-4 text-sm text-red-100"><span>{t.ui.pageFailed}</span><button type="button" onClick={() => void loadPage(failedPage.cursor, failedPage.append)} className="min-h-10 border border-red-300/50 px-3">{t.ui.retryPage}</button></div>}
      {photos.length === 0 ? <p className="border border-dashed border-white/15 py-14 text-center text-cream/50">{t.ui.noPublished}</p> : (
        <div className="grid gap-5 lg:grid-cols-2">
          {photos.map((photo) => (
            <article key={photo.photoId} className="border border-white/10 bg-navy-800/45 p-4 sm:p-5">
              <div className="grid gap-4 sm:grid-cols-[9rem_minmax(0,1fr)]">
                <GalleryAdminThumbnail photoId={photo.photoId} src={`/gallery-media/${photo.photoId}/${photo.activeVersion}/thumbnail`} />
                <div className="min-w-0 text-sm">
                  <p className="font-medium text-gold-400">© {photo.photographerName}</p>
                  <p className="mt-2 text-cream/70">{t.ui.takenLabel}{photo.takenDate}</p>
                  {photo.stadium && <p className="mt-1 text-cream/60">{t.ui.locationLabel}{photo.stadium}</p>}
                  {photo.description && <p className="mt-3 break-words text-cream/75">{photo.description}</p>}
                  <time dateTime={photo.publishedAt} className="mt-3 block text-xs text-cream/45">{t.ui.publishedLabel}{formatAdminDate(photo.publishedAt, locale)}</time>
                </div>
              </div>
              <button type="button" disabled={hideState === 'submitting'} onClick={() => beginHide(photo)} className="mt-4 min-h-10 w-full border border-red-400/40 px-3 text-sm text-red-200 disabled:opacity-50">{t.ui.hide}</button>
            </article>
          ))}
        </div>
      )}
      {nextCursor !== null && <button type="button" disabled={loading} onClick={() => void loadPage(nextCursor, true)} className="min-h-11 w-full border border-white/20 text-sm text-cream/75 disabled:opacity-50">{loading ? t.ui.loading : t.ui.loadMore}</button>}
    </div>
  )
}

function ProcessingFailedGalleryList() {
  const { t, locale } = useI18n()
  const [photos, setPhotos] = useState<readonly GalleryAdminProcessingFailedPhoto[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [failedPage, setFailedPage] = useState<{ cursor: string | null, append: boolean, code: string } | null>(null)
  const [hidePhoto, setHidePhoto] = useState<GalleryAdminProcessingFailedPhoto | null>(null)
  const [hideState, setHideState] = useState<'idle' | 'confirming' | 'submitting' | 'success' | 'refresh-failed' | 'state-changed' | 'not-found' | 'outcome-unknown' | 'unauthorized' | 'invalid-response' | 'unexpected'>('idle')
  const controllerRef = useRef<AbortController | null>(null)
  const requestSequence = useRef(0)
  const loadedCursors = useRef(new Set<string>())
  const mountedRef = useRef(true)
  const hideInFlightRef = useRef(false)

  const loadPage = useCallback(async (cursor: string | null, append: boolean): Promise<boolean> => {
    const cursorKey = cursor ?? '__first_page__'
    if (append && loadedCursors.current.has(cursorKey)) return true
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    const sequence = ++requestSequence.current
    if (!append) loadedCursors.current.clear()
    setLoading(true)
    setFailedPage(null)
    try {
      const page = await fetchGalleryAdminProcessingFailedPhotos({ limit: 20, cursor, signal: controller.signal })
      if (controller.signal.aborted || sequence !== requestSequence.current || !mountedRef.current) return false
      loadedCursors.current.add(cursorKey)
      setPhotos((current) => {
        if (!append) return page.photos
        const known = new Set(current.map((photo) => photo.photoId))
        return [...current, ...page.photos.filter((photo) => !known.has(photo.photoId))]
      })
      setNextCursor(page.nextCursor)
      return true
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return false
      if (sequence !== requestSequence.current || !mountedRef.current) return false
      const code = cause instanceof GalleryAdminApiError ? cause.code : 'OUTCOME_UNKNOWN'
      setFailedPage({ cursor, append, code })
      return false
    } finally {
      if (!controller.signal.aborted && sequence === requestSequence.current && mountedRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadPage(null, false)
    return () => {
      mountedRef.current = false
      requestSequence.current += 1
      controllerRef.current?.abort()
    }
  }, [loadPage])

  const beginHide = (photo: GalleryAdminProcessingFailedPhoto) => {
    if (hideInFlightRef.current) return
    setHidePhoto(photo)
    setHideState('confirming')
  }

  const cancelHide = () => {
    if (hideState !== 'confirming') return
    setHidePhoto(null)
    setHideState('idle')
  }

  const confirmHide = async () => {
    const photo = hidePhoto
    if (photo === null || hideState !== 'confirming' || hideInFlightRef.current) return
    hideInFlightRef.current = true
    setHideState('submitting')
    try {
      await hideGalleryAdminPhoto(photo.photoId)
      if (!mountedRef.current) return
      const refreshed = await loadPage(null, false)
      if (!mountedRef.current) return
      setHidePhoto(null)
      setHideState(refreshed ? 'success' : 'refresh-failed')
    } catch (cause) {
      if (!mountedRef.current) return
      if (cause instanceof DOMException && cause.name === 'AbortError') {
        setHideState('outcome-unknown')
      } else if (cause instanceof GalleryAdminApiError) {
        setHideState(cause.code === 'STATE_CHANGED' ? 'state-changed'
          : cause.code === 'NOT_FOUND' ? 'not-found'
            : cause.code === 'OUTCOME_UNKNOWN' ? 'outcome-unknown'
              : cause.code === 'UNAUTHORIZED' ? 'unauthorized'
                : cause.code === 'INVALID_RESPONSE' ? 'invalid-response' : 'unexpected')
      } else {
        setHideState('unexpected')
      }
    } finally {
      hideInFlightRef.current = false
    }
  }

  const refreshAfterUnconfirmedHide = async () => {
    setHidePhoto(null)
    setHideState('idle')
    await loadPage(null, false)
  }

  const errorMessage = failedPage?.code === 'UNAUTHORIZED'
    ? t.ui.unauthorized
    : failedPage?.code === 'INVALID_RESPONSE'
      ? t.ui.invalidResponse
      : t.ui.failedLoad

  if (loading && photos.length === 0) return <p role="status" className="py-16 text-center text-cream/60">{t.ui.failedLoading}</p>
  if (failedPage && photos.length === 0) return (
    <div role="alert" className="border border-red-400/30 bg-red-950/25 p-8 text-center text-red-100">
      <p>{errorMessage}</p>
      <button type="button" onClick={() => void loadPage(failedPage.cursor, failedPage.append)} className="mt-4 min-h-11 border border-red-300/50 px-4">{t.ui.refresh}</button>
    </div>
  )

  return (
    <div className="space-y-5">
      {hideState === 'success' && <p role="status" className="border border-emerald-300/30 bg-emerald-950/25 p-4 text-sm text-emerald-100">{t.ui.failedHidden}</p>}
      {hideState === 'refresh-failed' && <p role="alert" className="border border-amber-300/30 bg-amber-950/25 p-4 text-sm text-amber-100">{t.ui.failedRefresh}</p>}
      {hidePhoto !== null && !['idle', 'success', 'refresh-failed'].includes(hideState) && (
        <section role="dialog" aria-modal="true" aria-labelledby="hide-processing-failed-title" className="border border-red-300/35 bg-navy-950 p-4 sm:p-5">
          <h3 id="hide-processing-failed-title" className="font-display text-xl font-bold text-cream">{t.ui.failedHideTitle}</h3>
          <div className="mt-4 grid gap-4 sm:grid-cols-[9rem_minmax(0,1fr)]">
            <div className="flex aspect-[4/3] items-center justify-center border border-dashed border-white/15 bg-navy-900 px-3 text-center text-xs text-cream/45" aria-label={t.ui.previewUnavailable}>{t.ui.previewUnavailable}</div>
            <div className="text-sm text-cream/75"><p>{t.ui.takenLabel}{hidePhoto.takenDate}</p><p className="mt-1">{t.ui.creditLabel}{hidePhoto.photographerName}</p><p className="mt-4 text-red-100">{t.ui.failedHideWarning}</p></div>
          </div>
          {hideState === 'state-changed' && <p role="alert" className="mt-4 text-sm text-amber-100">{t.ui.failedChanged}</p>}
          {hideState === 'not-found' && <p role="alert" className="mt-4 text-sm text-amber-100">{t.ui.failedNotFound}</p>}
          {hideState === 'outcome-unknown' && <p role="alert" className="mt-4 text-sm text-amber-100">{t.ui.failedHideUnknown}</p>}
          {hideState === 'unauthorized' && <p role="alert" className="mt-4 text-sm text-red-100">{t.ui.unauthorized}</p>}
          {hideState === 'invalid-response' && <p role="alert" className="mt-4 text-sm text-amber-100">{t.ui.failedHideInvalid}</p>}
          {hideState === 'unexpected' && <p role="alert" className="mt-4 text-sm text-amber-100">{t.ui.failedHideUnexpected}</p>}
          <div className="mt-5 flex flex-wrap justify-end gap-3">
            {hideState === 'confirming' && <button type="button" onClick={cancelHide} className="min-h-11 border border-white/20 px-4 text-sm text-cream/75">{t.ui.cancel}</button>}
            {hideState === 'confirming' && <button type="button" onClick={() => void confirmHide()} className="min-h-11 bg-red-500 px-4 text-sm font-medium text-white">{t.ui.failedHideConfirm}</button>}
            {hideState === 'submitting' && <button type="button" disabled className="min-h-11 bg-red-500 px-4 text-sm font-medium text-white opacity-50">{t.ui.failedHidePending}</button>}
            {!['confirming', 'submitting'].includes(hideState) && <button type="button" onClick={() => void refreshAfterUnconfirmedHide()} className="min-h-11 border border-amber-300/50 px-4 text-sm text-amber-100">{t.ui.closeRefresh}</button>}
          </div>
        </section>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-cream/60">{formatMessage(t.ui.failedCount, photos.length)}</p>
        <button type="button" disabled={loading} onClick={() => void loadPage(null, false)} className="inline-flex min-h-11 items-center gap-2 border border-white/20 px-4 text-sm text-cream/75 disabled:opacity-50"><RefreshCw size={16} className={loading ? 'animate-spin' : ''} />{t.ui.refresh}</button>
      </div>
      {failedPage && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 border border-red-400/30 bg-red-950/25 p-4 text-sm text-red-100"><span>{errorMessage} {t.ui.noAutoRetry}</span><button type="button" onClick={() => void loadPage(failedPage.cursor, failedPage.append)} className="min-h-10 border border-red-300/50 px-3">{t.ui.retryPage}</button></div>}
      {photos.length === 0 ? <p className="border border-dashed border-white/15 py-14 text-center text-cream/50">{t.ui.noFailed}</p> : (
        <div className="grid gap-5 lg:grid-cols-2">
          {photos.map((photo) => (
            <article key={photo.photoId} className="border border-white/10 bg-navy-800/45 p-4 sm:p-5">
              <div className="grid gap-4 sm:grid-cols-[9rem_minmax(0,1fr)]">
                <div className="flex aspect-[4/3] items-center justify-center border border-dashed border-white/15 bg-navy-950 px-3 text-center text-xs text-cream/45" aria-label={t.ui.previewUnavailable}>{t.ui.previewUnavailable}</div>
                <div className="min-w-0 text-sm">
                  <p className="font-medium text-gold-400">© {photo.photographerName}</p>
                  <p className="mt-2 text-cream/70">{t.ui.takenLabel}{photo.takenDate}</p>
                  {photo.stadium && <p className="mt-1 text-cream/60">{t.ui.locationLabel}{photo.stadium}</p>}
                  {photo.description && <p className="mt-3 break-words text-cream/75">{photo.description}</p>}

                  <time dateTime={photo.createdAt} className="mt-3 block text-xs text-cream/45">{t.ui.createdLabel}{formatAdminDate(photo.createdAt, locale)}</time>
                  <time dateTime={photo.updatedAt} className="mt-1 block text-xs text-cream/45">{t.ui.updatedLabel}{formatAdminDate(photo.updatedAt, locale)}</time>
                  {photo.processingErrorCode && <p className="mt-3 break-all text-xs text-red-200">{t.ui.errorCodeLabel}{photo.processingErrorCode}</p>}
                </div>
              </div>
              <button type="button" disabled={hideState === 'submitting'} onClick={() => beginHide(photo)} className="mt-4 min-h-10 w-full border border-red-400/40 px-3 text-sm text-red-200 disabled:opacity-50">{t.ui.hideFailed}</button>
            </article>
          ))}
        </div>
      )}
      {nextCursor !== null && <button type="button" disabled={loading} onClick={() => void loadPage(nextCursor, true)} className="min-h-11 w-full border border-white/20 text-sm text-cream/75 disabled:opacity-50">{loading ? t.ui.loading : t.ui.loadMore}</button>}
    </div>
  )
}

function PendingGalleryReview() {
  const { t, locale } = useI18n()
  const [photos, setPhotos] = useState<readonly GalleryAdminPendingPhoto[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [notice, setNotice] = useState<keyof typeof t.ui | null>(null)
  const listController = useRef<AbortController | null>(null)
  const listSequence = useRef(0)
  const [generatedPreviews, setGeneratedPreviews] = useState(() => new Set<string>())
  const mutationInFlight = useRef(false)

  const loadPage = useCallback(async (cursor: string | null, append: boolean) => {
    listController.current?.abort()
    const controller = new AbortController()
    listController.current = controller
    const sequence = ++listSequence.current
    setLoading(true)
    setLoadError(false)
    try {
      const page = await fetchGalleryAdminPendingPhotos(cursor, controller.signal)
      if (controller.signal.aborted || sequence !== listSequence.current) return
      setPhotos((current) => append ? [...current, ...page.photos] : page.photos)
      setNextCursor(page.nextCursor)
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return
      if (sequence === listSequence.current) setLoadError(true)
    } finally {
      if (!controller.signal.aborted && sequence === listSequence.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadPage(null, false)
    return () => listController.current?.abort()
  }, [loadPage])

  const generatePreview = async (photoId: string) => {
    if (mutationInFlight.current) return
    mutationInFlight.current = true
    setBusyId(photoId)
    setNotice(null)
    try {
      await generateGalleryAdminPreview(photoId)
      setGeneratedPreviews((current) => new Set(current).add(photoId))
    } catch (cause) {
      if (cause instanceof GalleryAdminApiError && cause.code === 'PREVIEW_PROCESSING') {
        setNotice('previewInProgress')
      } else if (cause instanceof GalleryAdminApiError && cause.code === 'STATE_CHANGED') {
        setNotice('pendingChanged')
      } else {
        setNotice('previewUnknown')
      }
    } finally {
      mutationInFlight.current = false
      setBusyId(null)
    }
  }

  const review = async (photoId: string, decision: 'approve' | 'reject') => {
    if (mutationInFlight.current) return
    mutationInFlight.current = true
    setBusyId(photoId)
    setNotice(null)
    try {
      await reviewGalleryAdminPhoto(photoId, decision)
      setNotice(decision === 'approve' ? 'approvedNotice' : 'rejectedNotice')
      await loadPage(null, false)
    } catch {
      setNotice('reviewUnknown')
    } finally {
      mutationInFlight.current = false
      setBusyId(null)
    }
  }

  if (loadError && photos.length === 0) return (
    <div className="border border-red-400/30 bg-red-950/25 p-8 text-center text-red-100">
      <p>{t.ui.pendingLoadFailed}</p>
      <button type="button" onClick={() => void loadPage(null, false)} className="mt-4 min-h-11 border border-red-300/50 px-4">{t.ui.reload}</button>
    </div>
  )
  if (loading && photos.length === 0) return <p role="status" className="py-16 text-center text-cream/60">{t.ui.pendingLoading}</p>

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-cream/60">{formatMessage(t.ui.pendingCount, photos.length)}</p>
        <button type="button" disabled={loading || busyId !== null} onClick={() => void loadPage(null, false)} className="inline-flex min-h-11 items-center gap-2 border border-white/20 px-4 text-sm text-cream/75 disabled:opacity-50"><RefreshCw size={16} className={loading ? 'animate-spin' : ''} />{t.ui.refresh}</button>
      </div>
      {notice && <p role="status" className="border border-amber-300/30 bg-amber-950/25 p-4 text-sm text-amber-100">{t.ui[notice]}</p>}
      {photos.length === 0 ? <p className="border border-dashed border-white/15 py-14 text-center text-cream/50">{t.ui.noPending}</p> : (
        <div className="grid gap-5 lg:grid-cols-2">
          {photos.map((photo) => (
            <article key={photo.photoId} className="border border-white/10 bg-navy-800/45 p-4 sm:p-5">
              <div className="grid gap-4 sm:grid-cols-[9rem_minmax(0,1fr)]">
                <GalleryAdminThumbnail photoId={photo.photoId} generated={generatedPreviews.has(photo.photoId)}
                  whenMissing={<button type="button" disabled={busyId !== null} onClick={() => void generatePreview(photo.photoId)} className="min-h-10 w-full border border-amber-300/50 px-3 text-sm text-amber-200 disabled:opacity-50">{t.ui.generatePreview}</button>} />
                <div className="min-w-0 text-sm">
                  <p className="font-medium text-gold-400">© {photo.photographerName}</p>
                  <p className="mt-2 text-cream/70">{t.ui.takenLabel}{photo.takenDate}</p>
                  <p className="mt-1 text-cream/60">{t.ui.locationLabel}{photo.stadium ?? t.ui.notProvided}</p>
                  <p className="mt-3 break-words text-cream/75">{photo.description ?? t.ui.noDescription}</p>
                  {photo.purgeAfter && <GalleryRetention deadline={photo.purgeAfter} />}
                  {photo.cleanupBlocked && <p className="mt-2 text-xs text-amber-200">{t.galleryLifecycle.cleanupBlocked}</p>}
                  <time dateTime={photo.createdAt} className="mt-3 block text-xs text-cream/45">{t.ui.submittedLabel}{formatAdminDate(photo.createdAt, locale)}</time>
                </div>
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                <button type="button" disabled={busyId !== null} onClick={() => void review(photo.photoId, 'approve')} className="inline-flex min-h-10 flex-1 items-center justify-center gap-1.5 bg-gold-500 px-3 text-sm font-medium text-navy-950 disabled:opacity-50"><Check size={15} />{t.ui.approve}</button>
                <button type="button" disabled={busyId !== null} onClick={() => void review(photo.photoId, 'reject')} className="inline-flex min-h-10 flex-1 items-center justify-center gap-1.5 border border-red-400/35 px-3 text-sm text-red-200 disabled:opacity-50"><X size={15} />{t.ui.reject}</button>
              </div>
            </article>
          ))}
        </div>
      )}
      {nextCursor && <button type="button" disabled={loading || busyId !== null} onClick={() => void loadPage(nextCursor, true)} className="min-h-11 w-full border border-white/20 text-sm text-cream/75 disabled:opacity-50">{loading ? t.ui.loading : t.ui.loadMore}</button>}
    </div>
  )
}

function formatAdminDate(value: string, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
  } catch {
    return value
  }
}
