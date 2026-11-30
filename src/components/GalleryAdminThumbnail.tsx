import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useI18n } from '../i18n'
import { fetchGalleryAdminPreview } from '../gallery/adminApi.ts'

type Preview = { kind: 'loading' | 'missing' | 'error' } | { kind: 'image'; url: string }

export function GalleryAdminThumbnail({ photoId, src, generated = false, whenMissing }: {
  photoId: string
  src?: string
  generated?: boolean
  whenMissing?: ReactNode
}) {
  const { t: { galleryLifecycle: t } } = useI18n()
  const container = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const [preview, setPreview] = useState<Preview>({kind:'loading'})
  const [loaded, setLoaded] = useState(false)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || !container.current) {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true)
        observer.disconnect()
      }
    }, {rootMargin:'160px'})
    observer.observe(container.current)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!visible) return
    const controller = new AbortController()
    let blobUrl: string | undefined
    setLoaded(false)
    setPreview({kind:'loading'})
    async function load() {
      try {
        const blob = src ? await loadDerivative(src, controller.signal) : await fetchGalleryAdminPreview(photoId, controller.signal)
        if (controller.signal.aborted) return
        if (blob === null) return setPreview({kind:generated ? 'error' : 'missing'})
        blobUrl = URL.createObjectURL(blob)
        setPreview({kind:'image',url:blobUrl})
      } catch {
        if (!controller.signal.aborted) setPreview({kind:'error'})
      }
    }
    void load()
    return () => {
      controller.abort()
      if (blobUrl) URL.revokeObjectURL(blobUrl)
    }
  }, [visible,photoId,src,generated,retry])

  return <div ref={container} className="min-w-0 space-y-1">
    <div className="flex aspect-[4/3] items-center justify-center overflow-hidden bg-navy-950 px-2 text-center text-xs text-cream/65">
      {preview.kind === 'image' && <img src={preview.url} alt={t.preview} className="h-full w-full object-contain"
        onLoad={() => setLoaded(true)} onError={() => setPreview({kind:'error'})} />}
      {preview.kind === 'loading' && <span>{t.previewLoading}</span>}
      {preview.kind === 'missing' && <span>{t.previewMissing}</span>}
      {preview.kind === 'error' && <button type="button" onClick={() => setRetry((n) => n+1)}
        className="text-amber-200">{generated ? t.previewGeneratedFailed : t.noPreview} {t.refresh}</button>}
    </div>
    {preview.kind === 'missing' && whenMissing}
    {generated && loaded && preview.kind === 'image' && <p role="status" className="text-xs text-emerald-200">{t.previewGenerated}</p>}
  </div>
}

async function loadDerivative(src: string, signal: AbortSignal): Promise<Blob | null> {
  const response = await fetch(src,{signal,credentials:'same-origin'})
  if (response.status === 404 && src.startsWith('/api/')) return null
  if (!response.ok || response.headers.get('content-type')?.split(';',1)[0] !== 'image/webp') throw Error('Preview unavailable')
  const blob = await response.blob()
  if (blob.size < 12) throw Error('Invalid preview')
  return blob
}
