import { formatMessage, useI18n, type Messages } from '../i18n'
import { ArrowDown, ArrowUp, ImagePlus, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { Turnstile, type TurnstileHandle } from '../components/Turnstile'
import {
  GallerySubmitApiError,
  createGallerySubmissionDraft,
  createGalleryUploadIdempotencyKey,
  finalizeGallerySubmission,
  isGallerySubmitCalendarDate,
  uploadGallerySubmissionPhoto,
  type GalleryDraftSession,
} from '../gallery/submitApi'
import { type GalleryUiFileIssueCode, formatGalleryFileSize, reorderGalleryItems, validateGalleryUiFiles } from '../gallery/ui.ts'
import { galleryConfig } from '../gallery/config.ts'
import { galleryStadiumLabel } from '../gallery/publicBrowse.ts'

const CUSTOM_LOCATION = '__custom__'
const STADIUMS = galleryConfig.locations.map((location) => location.name)
const FIELD = 'mt-2 min-h-11 w-full border border-white/15 bg-navy-900 px-3 py-2 text-cream outline-none focus:border-gold-500'
const TURNSTILE_SITE_KEY = import.meta.env?.VITE_TURNSTILE_SITE_KEY as string | undefined

interface DraftPhoto {
  id: string
  idempotencyKey: string
  file: File
  previewUrl: string
  photographerName: string | null
  takenDate: string
  stadium: string
  customStadium: string
  description: string
  errors: GalleryUiFileIssueCode[]
  uploadStatus: 'waiting' | 'uploading' | 'uploaded' | 'failed' | 'unknown'
}

type SubmitState = 'idle' | 'drafting' | 'uploading' | 'finalizing' | 'success' | 'error' | 'unknown'

export function GallerySubmit() {
  const { t, locale } = useI18n()
  const [photos, setPhotos] = useState<DraftPhoto[]>([])
  const [sharedPhotographer, setSharedPhotographer] = useState('')
  const [batchDate, setBatchDate] = useState('')
  const [batchStadium, setBatchStadium] = useState('')
  const [batchCustomStadium, setBatchCustomStadium] = useState('')
  const [selectionError, setSelectionError] = useState<GalleryUiFileIssueCode | null>(null)
  const [licenseAccepted, setLicenseAccepted] = useState(false)
  const [uploaderNickname, setUploaderNickname] = useState('')
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null)
  const [turnstileError, setTurnstileError] = useState(false)
  const [submitState, setSubmitState] = useState<SubmitState>('idle')
  const [submitMessage, setSubmitMessage] = useState<keyof Messages['ui'] | null>(null)
  const [uploadProgress, setUploadProgress] = useState(0)
  const previewUrls = useRef(new Set<string>())
  const turnstileRef = useRef<TurnstileHandle>(null)
  const requestSequence = useRef(0)
  const requestController = useRef<AbortController | null>(null)
  const submitting = useRef(false)
  const sensitiveSession = useRef<GalleryDraftSession | null>(null)

  useEffect(() => () => {
    requestSequence.current += 1
    requestController.current?.abort()
    for (const url of previewUrls.current) URL.revokeObjectURL(url)
    previewUrls.current.clear()
    sensitiveSession.current = null
  }, [])

  const busy = submitState === 'drafting' || submitState === 'uploading' || submitState === 'finalizing'
  const formValid = useMemo(() => photos.length > 0 && photos.every((photo) => isPhotoValid(photo, sharedPhotographer)), [photos, sharedPhotographer])
  const canSubmit = formValid && licenseAccepted && Boolean(turnstileToken) && Boolean(TURNSTILE_SITE_KEY)
    && isOptionalNicknameValid(uploaderNickname) && !busy && submitState !== 'unknown'

  const selectFiles = (files: FileList | null) => {
    if (!files || busy || submitState === 'unknown') return
    const selected = [...files]
    const issues = validateGalleryUiFiles(selected, photos.length, 'fan')
    const countError = issues.find((issue) => issue.code === 'TOO_MANY_PHOTOS')
    if (countError) {
      setSelectionError('TOO_MANY_PHOTOS')
      return
    }
    setSelectionError(null)
    const additions: DraftPhoto[] = selected.map((file) => {
      const previewUrl = URL.createObjectURL(file)
      previewUrls.current.add(previewUrl)
      return {
        id: crypto.randomUUID(),
        idempotencyKey: createGalleryUploadIdempotencyKey(),
        file,
        previewUrl,
        photographerName: null,
        takenDate: '',
        stadium: '',
        customStadium: '',
        description: '',
        errors: issues.filter((issue) => issue.fileName === file.name).map((issue) => issue.code),
        uploadStatus: 'waiting',
      }
    })
    setPhotos((current) => [...current, ...additions])
    setSubmitState('idle')
    setSubmitMessage(null)
  }

  const updatePhoto = (id: string, patch: Partial<DraftPhoto>) => {
    if (busy || submitState === 'unknown') return
    setPhotos((current) => current.map((photo) => photo.id === id ? { ...photo, ...patch } : photo))
  }

  const removePhoto = (id: string) => {
    if (busy || submitState === 'unknown') return
    setPhotos((current) => {
      const removed = current.find((photo) => photo.id === id)
      if (removed) {
        URL.revokeObjectURL(removed.previewUrl)
        previewUrls.current.delete(removed.previewUrl)
      }
      return current.filter((photo) => photo.id !== id)
    })
  }

  const movePhoto = (from: number, to: number) => {
    if (!busy && submitState !== 'unknown') setPhotos((current) => reorderGalleryItems(current, from, to))
  }

  const submit = async () => {
    if (submitting.current || !canSubmit || !turnstileToken) return
    submitting.current = true
    const sequence = ++requestSequence.current
    const controller = new AbortController()
    requestController.current = controller
    setSubmitState('drafting')
    setSubmitMessage(null)
    setUploadProgress(0)

    try {
      setPhotos((current) => current.map((photo) => ({ ...photo, uploadStatus: 'waiting' })))
      const trimmedNickname = uploaderNickname.trim()
      const session = await createGallerySubmissionDraft({
        photoCount: photos.length,
        turnstileToken,
        ...(trimmedNickname ? { uploaderNickname: trimmedNickname } : {}),
      }, controller.signal)
      sensitiveSession.current = session
      setSubmitState('uploading')

      for (let index = 0; index < photos.length; index += 1) {
        const photo = photos[index]
        setPhotos((current) => current.map((item) => item.id === photo.id
          ? { ...item, uploadStatus: 'uploading' }
          : item))
        await uploadGallerySubmissionPhoto(session, {
          file: photo.file,
          idempotencyKey: photo.idempotencyKey,
          metadata: {
            takenDate: photo.takenDate,
            photographerName: (photo.photographerName ?? sharedPhotographer).trim(),
            stadium: selectedStadium(photo),
            description: photo.description.trim() || null,
          },
        }, controller.signal)
        if (sequence !== requestSequence.current) return
        setPhotos((current) => current.map((item) => item.id === photo.id
          ? { ...item, uploadStatus: 'uploaded' }
          : item))
        setUploadProgress(index + 1)
      }

      setSubmitState('finalizing')
      const result = await finalizeGallerySubmission(session, controller.signal)
      if (sequence !== requestSequence.current) return
      if (result.acceptedPhotoCount !== photos.length) {
        throw new GallerySubmitApiError('finalize', 'INVALID_RESPONSE')
      }

      sensitiveSession.current = null
      for (const url of previewUrls.current) URL.revokeObjectURL(url)
      previewUrls.current.clear()
      setPhotos([])
      setSharedPhotographer('')
      setBatchDate('')
      setBatchStadium('')
      setBatchCustomStadium('')
      setLicenseAccepted(false)
      setUploaderNickname('')
      setTurnstileToken(null)
      turnstileRef.current?.reset()
      setSubmitState('success')
      setSubmitMessage('submitApprovedLater')
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return
      if (sequence !== requestSequence.current) return
      turnstileRef.current?.reset()
      setTurnstileToken(null)
      if (cause instanceof GallerySubmitApiError && cause.kind === 'OUTCOME_UNKNOWN') {
        if (cause.phase === 'upload') markActiveUpload(setPhotos, 'unknown')
        setSubmitState('unknown')
        setSubmitMessage(unknownOutcomeMessage(cause.phase))
      } else {
        if (cause instanceof GallerySubmitApiError && cause.phase === 'upload') markActiveUpload(setPhotos, 'failed')
        sensitiveSession.current = null
        setSubmitState('error')
        setSubmitMessage('submitIncomplete')
      }
    } finally {
      if (sequence === requestSequence.current) {
        submitting.current = false
        requestController.current = null
      }
    }
  }

  return (
    <div className="mx-auto max-w-5xl px-4 py-10 md:px-6 md:py-16">
      <header className="mb-8">
        <p className="text-sm tracking-[0.25em] text-gold-500">FAN CONTRIBUTION</p>
        <h1 className="mt-2 font-display text-3xl font-bold text-cream sm:text-4xl md:text-5xl">{t.browse.submit}</h1>
        <p className="mt-4 max-w-3xl leading-relaxed text-cream/65">{t.ui.submitIntro}</p>
      </header>

      <section className="border border-white/10 bg-navy-800/45 p-4 sm:p-6" aria-labelledby="select-photo-heading">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 id="select-photo-heading" className="font-display text-xl font-bold text-cream">{t.ui.choosePhotos}</h2>
            <p className="mt-1 text-sm text-cream/55">{formatMessage(t.ui.submitLimits, galleryConfig.maxPhotos, galleryConfig.maxFileMiB)}</p>
          </div>
          <label className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 bg-gold-500 px-5 py-3 text-sm font-medium text-navy-950 transition hover:bg-gold-400">
            <ImagePlus size={18} />{t.ui.selectPhotos}
            <input disabled={busy || submitState === 'unknown'} type="file" accept="image/jpeg,image/png,image/webp" multiple className="sr-only" onChange={(event) => { selectFiles(event.target.files); event.target.value = '' }} />
          </label>
        </div>
        <p className="mt-4 text-sm text-cream/60" aria-live="polite">{formatMessage(t.ui.selectedCount, photos.length, galleryConfig.maxPhotos)}</p>
        {selectionError && <p role="alert" className="mt-3 border border-red-400/30 bg-red-950/30 p-3 text-sm text-red-200">{fileIssueLabel(t.ui, selectionError)}</p>}
      </section>

      {photos.length > 1 && (
        <fieldset disabled={busy || submitState === 'unknown'} className="mt-6 grid gap-4 border border-white/15 p-4 sm:grid-cols-3">
          <legend className="px-2 text-cream">{t.ui.batchSettings}</legend>
          <label className="text-sm text-cream/75">{t.ui.sharedPhotographer}<input maxLength={100} value={sharedPhotographer}
            onChange={(event) => setSharedPhotographer(event.target.value)} className={FIELD} /></label>
          <div>
            <label className="text-sm text-cream/75">{t.ui.batchDate}<input type="date" value={batchDate}
              onChange={(event) => setBatchDate(event.target.value)} className={FIELD} /></label>
            <button type="button" disabled={!isGallerySubmitCalendarDate(batchDate)} className="min-h-11 text-sm text-gold-300 disabled:opacity-40"
              onClick={() => setPhotos((current) => current.map((photo) => ({ ...photo, takenDate: batchDate })))}>{t.ui.applyDate}</button>
          </div>
          <div>
            <label className="text-sm text-cream/75">{t.ui.batchLocation}<select value={batchStadium}
              onChange={(event) => setBatchStadium(event.target.value)} className={FIELD}>
              <option value="">{t.ui.unspecified}</option>
              {STADIUMS.map((stadium) => <option key={stadium} value={stadium}>{galleryStadiumLabel(stadium)}</option>)}<option value={CUSTOM_LOCATION}>{t.browse.customLocation}</option>
            </select></label>
            {batchStadium === CUSTOM_LOCATION && <label className="text-sm text-cream/75">{t.ui.batchCustomLocation}<input maxLength={120}
              value={batchCustomStadium} onChange={(event) => setBatchCustomStadium(event.target.value)} className={FIELD} /></label>}
            <button type="button" disabled={batchStadium === CUSTOM_LOCATION && !batchCustomStadium.trim()}
              className="min-h-11 text-sm text-gold-300 disabled:opacity-40" onClick={() => setPhotos((current) => current.map((photo) => ({
                ...photo, stadium: batchStadium, customStadium: batchStadium === CUSTOM_LOCATION ? batchCustomStadium : '',
              })))}>{t.ui.applyLocation}</button>
          </div>
        </fieldset>
      )}
      <div className="mt-6 space-y-5">
        {photos.map((photo, index) => (
          <article key={photo.id} className="border border-white/10 bg-navy-950/55 p-4 sm:p-5">
            <div className="grid gap-5 md:grid-cols-[12rem_minmax(0,1fr)]">
              <div>
                <img src={photo.previewUrl} alt={formatMessage(t.ui.submissionPreview, index + 1)} className="aspect-[4/3] w-full border border-white/10 object-cover" />
                <p className="mt-2 break-all text-xs text-cream/60">{photo.file.name}</p>
                <p className="mt-1 text-xs text-cream/45">{formatGalleryFileSize(photo.file.size)}</p>
                <p className="mt-1 text-xs text-gold-300" aria-live="polite">{uploadStatusLabel(photo.uploadStatus, t.ui)}</p>
                {photo.errors.map((error) => <p key={error} role="alert" className="mt-2 text-xs text-red-300">{fileIssueLabel(t.ui, error)}</p>)}
                <div className="mt-3 flex gap-2">
                  <button type="button" disabled={busy || index === 0} onClick={() => movePhoto(index, index - 1)} aria-label={formatMessage(t.ui.moveEarlier, index + 1)} className="flex h-11 flex-1 items-center justify-center border border-white/15 text-cream/70 hover:text-gold-400 disabled:opacity-30"><ArrowUp size={17} /></button>
                  <button type="button" disabled={busy || index === photos.length - 1} onClick={() => movePhoto(index, index + 1)} aria-label={formatMessage(t.ui.moveLater, index + 1)} className="flex h-11 flex-1 items-center justify-center border border-white/15 text-cream/70 hover:text-gold-400 disabled:opacity-30"><ArrowDown size={17} /></button>
                  <button type="button" disabled={busy} onClick={() => removePhoto(photo.id)} aria-label={formatMessage(t.ui.removePhoto, index + 1)} className="flex h-11 flex-1 items-center justify-center border border-red-400/30 text-red-200 hover:bg-red-950/30 disabled:opacity-30"><Trash2 size={17} /></button>
                </div>
              </div>
              <div className="grid content-start gap-4 sm:grid-cols-2">
                <div>
                  <label className="text-sm text-cream/75">{t.ui.credit} <span className="text-gold-400">*</span><input maxLength={100} disabled={busy}
                    value={photo.photographerName ?? sharedPhotographer} onChange={(event) => updatePhoto(photo.id, { photographerName: event.target.value })} className={FIELD} /></label>
                  {photos.length > 1 && photo.photographerName !== null && <button type="button" disabled={busy}
                    onClick={() => updatePhoto(photo.id, { photographerName: null })} className="min-h-11 text-sm text-gold-300">{t.ui.useShared}</button>}
                </div>
                <label className="text-sm text-cream/75">{t.ui.taken} <span className="text-gold-400">*</span><input type="date" disabled={busy} value={photo.takenDate} onChange={(event) => updatePhoto(photo.id, { takenDate: event.target.value })} className="mt-2 min-h-11 w-full border border-white/15 bg-navy-900 px-3 py-2 text-cream outline-none focus:border-gold-500" /></label>
                <label className="text-sm text-cream/75">{t.browse.location}<select disabled={busy} value={photo.stadium} onChange={(event) => updatePhoto(photo.id, { stadium: event.target.value })} className={FIELD}><option value="">{t.ui.choose}</option>{STADIUMS.map((stadium) => <option key={stadium} value={stadium}>{galleryStadiumLabel(stadium)}</option>)}<option value={CUSTOM_LOCATION}>{t.browse.customLocation}</option></select></label>
                {photo.stadium === CUSTOM_LOCATION && <label className="text-sm text-cream/75">{t.ui.customLocation}<input maxLength={120} disabled={busy} value={photo.customStadium} onChange={(event) => updatePhoto(photo.id, { customStadium: event.target.value })} className="mt-2 min-h-11 w-full border border-white/15 bg-navy-900 px-3 py-2 text-cream outline-none focus:border-gold-500" /></label>}
                <label className="text-sm text-cream/75 sm:col-span-2">{t.ui.description}<textarea maxLength={1000} disabled={busy} rows={3} value={photo.description} onChange={(event) => updatePhoto(photo.id, { description: event.target.value })} className="mt-2 w-full resize-y border border-white/15 bg-navy-900 px-3 py-2 text-cream outline-none focus:border-gold-500" /></label>
              </div>
            </div>
          </article>
        ))}
      </div>

      <section className="mt-8 space-y-4 border border-white/10 bg-navy-800/45 p-5 sm:p-6">
        <label className="block text-sm text-cream/75">{t.ui.nickname}<input maxLength={60} disabled={busy || submitState === 'unknown'} value={uploaderNickname} onChange={(event) => setUploaderNickname(event.target.value)} className="mt-2 min-h-11 w-full border border-white/15 bg-navy-900 px-3 py-2 text-cream outline-none focus:border-gold-500" /></label>
        <label className="flex items-start gap-3 text-sm leading-relaxed text-cream/75"><input disabled={busy || submitState === 'unknown'} type="checkbox" checked={licenseAccepted} onChange={(event) => setLicenseAccepted(event.target.checked)} className="mt-1 h-4 w-4 accent-gold-500" />{t.ui.rights}</label>
        {TURNSTILE_SITE_KEY
          ? <Turnstile ref={turnstileRef} siteKey={TURNSTILE_SITE_KEY} action="gallery_submit_init" language={locale === 'zh-Hant' ? 'zh-tw' : locale} onToken={(token) => { setTurnstileToken(token); setTurnstileError(false) }} onExpired={() => setTurnstileToken(null)} onError={() => { setTurnstileToken(null); setTurnstileError(true) }} />
          : <p role="alert" className="border border-red-400/30 bg-red-950/30 p-3 text-sm text-red-200">{t.ui.verificationUnavailable}</p>}
        {turnstileError && <p role="alert" className="text-sm text-red-200">{t.ui.verificationFailed}</p>}
        <button type="button" disabled={!canSubmit} onClick={() => void submit()} className="w-full bg-gold-500 px-6 py-3 font-medium text-navy-950 transition hover:bg-gold-400 disabled:cursor-not-allowed disabled:bg-white/10 disabled:text-cream/40">
          {submitState === 'drafting' ? t.ui.drafting : submitState === 'uploading' ? formatMessage(t.ui.uploadProgress, uploadProgress, photos.length) : submitState === 'finalizing' ? t.ui.finalizing : t.ui.submit}
        </button>
        {submitMessage && <p role="status" className={`text-center text-sm ${submitState === 'success' ? 'text-emerald-300' : submitState === 'unknown' ? 'text-amber-200' : 'text-red-200'}`}>{t.ui[submitMessage]}</p>}
        <p className="text-center text-xs text-cream/45">{t.ui.submitHelp}</p>
      </section>
    </div>
  )
}

function selectedStadium(photo: DraftPhoto): string | null {
  const value = photo.stadium === CUSTOM_LOCATION ? photo.customStadium.trim() : photo.stadium.trim()
  return value || null
}

function isPhotoValid(photo: DraftPhoto, sharedPhotographer: string): boolean {
  const photographerName = (photo.photographerName ?? sharedPhotographer).trim()
  const stadium = selectedStadium(photo)
  return photo.errors.length === 0
    && photographerName.length >= 1 && photographerName.length <= 100
    && isGallerySubmitCalendarDate(photo.takenDate)
    && (stadium === null || stadium.length <= 120)
    && photo.description.trim().length <= 1000
}

function markActiveUpload(
  update: Dispatch<SetStateAction<DraftPhoto[]>>,
  status: 'failed' | 'unknown',
): void {
  update((current) => current.map((photo) => photo.uploadStatus === 'uploading'
    ? { ...photo, uploadStatus: status }
    : photo))
}

function isOptionalNicknameValid(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.length === 0 || ([...trimmed].length <= 60 && !/\p{Cc}/u.test(trimmed))
}

function uploadStatusLabel(status: DraftPhoto['uploadStatus'], ui: Messages['ui']): string {
  if (status === 'uploading') return ui.uploading
  if (status === 'uploaded') return ui.uploaded
  if (status === 'failed') return ui.uploadFailed
  if (status === 'unknown') return ui.uploadUnknown
  return ui.waiting
}

function unknownOutcomeMessage(phase: 'draft' | 'upload' | 'finalize'): keyof Messages['ui'] {
  if (phase === 'draft') return 'draftUnknown'
  if (phase === 'upload') return 'photoUploadUnknown'
  return 'finalizeUnknown'
}

function fileIssueLabel(ui: Messages['ui'], code: GalleryUiFileIssueCode): string {
  if (code === 'TOO_MANY_PHOTOS') return formatMessage(ui.tooMany, galleryConfig.maxPhotos)
  if (code === 'FILE_TOO_LARGE') return formatMessage(ui.tooLarge, galleryConfig.maxFileMiB)
  return ui.invalidMedia
}
