import { ChevronLeft, ChevronRight, ImagePlus, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { formatMessage, useI18n } from '../i18n'
import {
  fetchGalleryBrowsePage,
  type GalleryBrowsePage,
  type SimpleV1PublicGalleryPhoto,
} from '../gallery/publicApi.ts'
import { groupGalleryItemsByDate } from '../gallery/ui.ts'
import { galleryStadiumLabel, type GalleryBrowseAlbum, type GalleryBrowseQuery } from '../gallery/publicBrowse.ts'

function GalleryLightbox({
  photos,
  activeIndex,
  onPrevious,
  onNext,
  canAdvance,
  total,
  onClose,
}: {
  photos: readonly SimpleV1PublicGalleryPhoto[]
  activeIndex: number
  onPrevious: () => void
  onNext: () => void
  canAdvance: boolean
  total?: number
  onClose: () => void
}) {
  const { t } = useI18n()
  const closeRef = useRef<HTMLButtonElement>(null)
  const photo = photos[activeIndex]

  useEffect(() => {
    closeRef.current?.focus()
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = previousOverflow }
  }, [])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
      if (event.key === 'ArrowLeft') onPrevious()
      if (event.key === 'ArrowRight' && canAdvance) onNext()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [onPrevious, onNext, onClose, canAdvance])

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="gallery-lightbox-title"
      className="fixed inset-0 z-[70] flex items-center justify-center bg-navy-950/95 p-3 backdrop-blur-sm sm:p-6"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}
    >
      <div className="relative max-h-full w-full max-w-5xl overflow-y-auto border border-white/15 bg-navy-900 shadow-2xl">
        <button ref={closeRef} type="button" onClick={onClose} aria-label={t.browse.closePhoto} className="absolute top-3 right-3 z-10 flex h-11 w-11 items-center justify-center bg-navy-950/85 text-cream hover:text-gold-400 focus-visible:outline-2 focus-visible:outline-gold-400">
          <X size={24} />
        </button>
        <div className="grid lg:grid-cols-[minmax(0,2fr)_minmax(18rem,1fr)]">
          <div className="relative flex min-h-64 items-center justify-center bg-black/40">
            <img src={photo.displayUrl} alt={formatMessage(t.ui.photoBy, photo.photographerName)} className="max-h-[75svh] w-full object-contain" />
            <button type="button" onClick={onPrevious} disabled={activeIndex === 0} aria-label={t.browse.previousPhoto} className="absolute left-2 flex h-11 w-11 items-center justify-center bg-navy-950/80 text-cream hover:text-gold-400 focus-visible:outline-2 focus-visible:outline-gold-400"><ChevronLeft /></button>
            <button type="button" onClick={onNext} disabled={!canAdvance} aria-label={t.browse.nextPhoto} className="absolute right-2 flex h-11 w-11 items-center justify-center bg-navy-950/80 text-cream hover:text-gold-400 focus-visible:outline-2 focus-visible:outline-gold-400"><ChevronRight /></button>
          </div>
          <div className="p-5 sm:p-7">
            <p className="text-xs tracking-[0.2em] text-amber-300">{formatMessage(t.ui.photoPosition, activeIndex + 1)}{total !== undefined && <> / {total}</>}</p>
            <h2 id="gallery-lightbox-title" className="mt-3 font-display text-2xl font-bold text-cream">© {photo.photographerName}</h2>
            <dl className="mt-5 space-y-3 text-sm">
              <div><dt className="text-cream/45">{t.ui.taken}</dt><dd className="mt-1 text-cream/85">{photo.takenDate}</dd></div>
              {photo.stadium && <div><dt className="text-cream/45">{t.browse.location}</dt><dd className="mt-1 text-cream/85">{galleryStadiumLabel(photo.stadium)}</dd></div>}
              {photo.description && <div><dt className="text-cream/45">{t.ui.description}</dt><dd className="mt-1 leading-relaxed text-cream/85">{photo.description}</dd></div>}
            </dl>
          </div>
        </div>
      </div>
    </div>
  )
}

const MODES = ['albums', 'photos', 'locations'] as const
const GRID = 'grid grid-cols-2 gap-2 sm:gap-4 md:grid-cols-3 xl:grid-cols-4'

export function Gallery() {
  const { t } = useI18n()
  const [mode, setMode] = useState<GalleryBrowseQuery['view']>('albums')
  const [album, setAlbum] = useState<GalleryBrowseAlbum | null>(null)
  const [location, setLocation] = useState<string | null | undefined>(undefined)

  let query: GalleryBrowseQuery = { view: mode }
  if (album) query = { view: 'photos', takenDate: album.takenDate, stadium: album.stadium }
  else if (location !== undefined) query = { view: 'photos', stadium: location }

  return (
    <div className="mx-auto max-w-7xl px-3 py-10 sm:px-4 md:px-6 md:py-16">
      <header className="mx-auto mb-8 max-w-3xl text-center">
        <h1 className="font-display text-3xl font-bold text-cream sm:text-4xl">{t.browse.title}</h1>
        <Link to="/gallery/submit/" className="mt-5 inline-flex min-h-11 w-full items-center justify-center gap-2 bg-gold-500 px-5 py-3 text-sm font-medium text-navy-950 transition hover:bg-gold-400 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gold-400 sm:w-auto">
          <ImagePlus size={18} aria-hidden="true" />
          {t.gallery.uploadPhoto}
        </Link>
      </header>
      <nav aria-label={t.browse.mode} className="mb-6 flex flex-wrap gap-2">
        {MODES.map((value) => (
          <button key={value} type="button" aria-pressed={mode === value}
            className="min-h-11 border border-white/20 px-4 text-cream aria-pressed:border-gold-500 aria-pressed:text-gold-300"
            onClick={() => { setMode(value); setAlbum(null); setLocation(undefined) }}>{t.browse[value]}</button>
        ))}
      </nav>
      {(album || location !== undefined) && (
        <div className="mb-6 flex flex-wrap items-center gap-4">
          <button type="button" className="min-h-11 text-gold-300" onClick={() => {
            setAlbum(null)
            setLocation(undefined)
          }}>{album ? t.browse.backAlbums : t.browse.backLocations}</button>
          <h2 className="font-display text-xl text-cream">
            {album ? <>{album.takenDate} · {(album.stadium === null ? t.browse.unspecified : galleryStadiumLabel(album.stadium))} · {formatMessage(t.ui.photoCount, album.count)}</> : (location == null ? t.browse.unspecified : galleryStadiumLabel(location))}
          </h2>
        </div>
      )}
      <GalleryResults key={JSON.stringify(query)} query={query} albumCount={album?.count}
        onAlbum={setAlbum} onLocation={setLocation} />
    </div>
  )
}

function GalleryResults({ query, albumCount, onAlbum, onLocation }: {
  query: GalleryBrowseQuery
  albumCount?: number
  onAlbum: (album: GalleryBrowseAlbum) => void
  onLocation: (location: string | null) => void
}) {
  const { t } = useI18n()
  const [page, setPage] = useState<GalleryBrowsePage>({ photos: [], albums: [], locations: [], nextCursor: null })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [activeIndex, setActiveIndex] = useState<number | null>(null)
  const pending = useRef<AbortController | null>(null)
  const { photos, albums, locations, nextCursor } = page
  const groups = useMemo(() => groupGalleryItemsByDate(photos), [photos])
  const photoIndexes = useMemo(() => new Map(photos.map((photo, index) => [photo.photoId, index])), [photos])

  const load = async (cursor: string | null, advance = false) => {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setLoading(true)
    setError(false)
    try {
      const result = await fetchGalleryBrowsePage(query, cursor, controller.signal)
      if (controller.signal.aborted) return
      const newPhotos = result.photos.filter((photo) => !photoIndexes.has(photo.photoId))
      setPage((current) => ({
        photos: [...current.photos, ...newPhotos],
        albums: [...current.albums, ...result.albums],
        locations: [...current.locations, ...result.locations],
        nextCursor: result.nextCursor,
      }))
      if (advance && newPhotos.length) setActiveIndex((index) => index === photos.length - 1 ? photos.length : index)
    } catch {
      if (!controller.signal.aborted) setError(true)
    } finally {
      if (pending.current === controller) pending.current = null
      if (!controller.signal.aborted) setLoading(false)
    }
  }

  useEffect(() => {
    // A different browsing scope remounts this component and cancels the previous request.
    void load(null)
    return () => {
      pending.current?.abort()
      pending.current = null
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const empty = photos.length + albums.length + locations.length === 0
  return (
    <>
      {albums.length > 0 && <ul className={GRID}>{albums.map((album) => (
        <li key={JSON.stringify([album.takenDate, album.stadium])}>
          <button type="button" onClick={() => onAlbum(album)} className="block w-full overflow-hidden border border-white/10 bg-navy-800/55 text-left text-cream hover:border-gold-500">
            <img src={'/gallery-media/' + album.coverPhotoId + '/' + album.coverVersion + '/thumbnail'} alt="" loading="lazy" className="aspect-[4/3] w-full object-cover" />
            <span className="block p-3">{album.takenDate} · {(album.stadium === null ? t.browse.unspecified : galleryStadiumLabel(album.stadium))} · {formatMessage(t.ui.photoCount, album.count)}</span>
          </button>
        </li>
      ))}</ul>}
      {locations.length > 0 && <ul className="flex flex-wrap gap-2">{locations.map((stadium) => (
        <li key={stadium ?? ''}><button type="button" onClick={() => onLocation(stadium)}
          className="min-h-11 border border-white/20 px-4 text-cream hover:border-gold-500">{stadium === null ? t.browse.unspecified : galleryStadiumLabel(stadium)}</button></li>
      ))}</ul>}
      {photos.length > 0 && <div className="space-y-12">
        {groups.map((group) => (
          <section key={group.takenDate} aria-labelledby={`gallery-date-${group.takenDate}`}>
            <div className="mb-4 flex items-center gap-4">
              <h2 id={`gallery-date-${group.takenDate}`} className="shrink-0 font-display text-xl font-bold text-gold-400 sm:text-2xl">{group.takenDate}</h2>
              <span className="h-px flex-1 bg-white/10" />
            </div>
            <ul className="grid grid-cols-2 gap-2 sm:gap-4 md:grid-cols-3 xl:grid-cols-4">
              {group.items.map((photo) => {
                const photoIndex = photoIndexes.get(photo.photoId)
                return (
                  <li key={photo.photoId}>
                    <button type="button" onClick={() => setActiveIndex(photoIndex ?? null)} className="group block w-full overflow-hidden border border-white/10 bg-navy-800/55 text-left transition hover:border-gold-500/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gold-400" aria-label={formatMessage(t.ui.openPhoto, photo.photographerName)}>
                      <div className="aspect-[4/3] overflow-hidden bg-navy-950">
                        <img src={photo.thumbnailUrl} alt={formatMessage(t.ui.thumbnailBy, photo.photographerName)} loading="lazy" className="h-full w-full object-cover transition duration-500 group-hover:scale-105" />
                      </div>
                      <div className="p-3 sm:p-4">
                        <p className="truncate text-sm font-medium text-cream">© {photo.photographerName}</p>
                        <p className="mt-1 truncate text-xs text-cream/50">{photo.takenDate}{photo.stadium ? ` · ${galleryStadiumLabel(photo.stadium)}` : ''}</p>
                      </div>
                    </button>
                  </li>
                )
              })}
            </ul>
          </section>
        ))}
      </div>}

      {loading && <p role="status" className="py-5 text-center text-cream/60">{t.browse.galleryLoading}</p>}
      {!loading && empty && !error && <p className="py-16 text-center text-cream/55">{t.browse.galleryEmpty}</p>}
      {error && <p role="alert" className="py-4 text-center text-red-200">{t.browse.galleryFailed}</p>}
      {!loading && (nextCursor !== null || error) && (
        <button type="button" onClick={() => void load(nextCursor)} className="mt-5 min-h-11 w-full border border-white/20 text-cream">
          {error ? t.browse.reload : t.galleryLifecycle.more}
        </button>
      )}
      {activeIndex !== null && (
        <GalleryLightbox photos={photos} activeIndex={activeIndex} total={albumCount}
          onPrevious={() => setActiveIndex(Math.max(0, activeIndex - 1))}
          canAdvance={activeIndex + 1 < photos.length || (!loading && nextCursor !== null)}
          onNext={() => {
            if (activeIndex + 1 < photos.length) setActiveIndex(activeIndex + 1)
            else if (nextCursor !== null) void load(nextCursor, true)
          }}
          onClose={() => setActiveIndex(null)} />
      )}
      {activeIndex !== null && (loading || error) && (
        <p role="status" className="fixed bottom-4 left-1/2 z-[71] -translate-x-1/2 bg-navy-950 p-3 text-cream">
          {loading ? t.browse.moreLoading : t.browse.nextFailed}
        </p>
      )}
    </>
  )
}
