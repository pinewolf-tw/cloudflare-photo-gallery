import type { GalleryBrowseAlbum, GalleryBrowseQuery } from './publicBrowse.ts'

const PUBLIC_PHOTOS_PATH = '/api/gallery/photos?limit=50'
const PHOTO_ID = /^photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/u
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u

export interface SimpleV1PublicGalleryPhoto {
  readonly photoId: string
  readonly takenDate: string
  readonly photographerName: string
  readonly stadium: string | null
  readonly description: string | null
  readonly publishedAt: string
  readonly activeVersion: number
  readonly thumbnailUrl: string
  readonly displayUrl: string
}

export async function fetchSimpleV1PublicGalleryPhotos(
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<readonly SimpleV1PublicGalleryPhoto[]> {
  const response = await request(PUBLIC_PHOTOS_PATH, {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal,
  })
  if (!response.ok) throw new Error('PUBLIC_GALLERY_REQUEST_FAILED')

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error('PUBLIC_GALLERY_INVALID_RESPONSE')
  }
  if (!isExactObject(payload, ['photos'])
    || !Array.isArray(payload.photos) || payload.photos.length > 50) {
    throw new Error('PUBLIC_GALLERY_INVALID_RESPONSE')
  }

  return Object.freeze(payload.photos.map(parsePhoto))
}

function parsePhoto(value: unknown): SimpleV1PublicGalleryPhoto {
  const keys = [
    'activeVersion', 'description', 'photoId', 'photographerName',
    'publishedAt', 'stadium', 'takenDate',
  ]
  if (!isExactObject(value, keys)
    || typeof value.photoId !== 'string' || !PHOTO_ID.test(value.photoId)
    || typeof value.takenDate !== 'string' || !isCalendarDate(value.takenDate)
    || !isSafeText(value.photographerName, 100)
    || !isNullableSafeText(value.stadium, 120)
    || !isNullableSafeText(value.description, 1_000)
    || typeof value.publishedAt !== 'string' || !isTimestamp(value.publishedAt)
    || !Number.isSafeInteger(value.activeVersion) || (value.activeVersion as number) < 1) {
    throw new Error('PUBLIC_GALLERY_INVALID_RESPONSE')
  }

  const activeVersion = value.activeVersion as number
  const mediaBase = `/gallery-media/${value.photoId}/${activeVersion}`
  return Object.freeze({
    photoId: value.photoId,
    takenDate: value.takenDate,
    photographerName: value.photographerName,
    stadium: value.stadium,
    description: value.description,
    publishedAt: value.publishedAt,
    activeVersion,
    thumbnailUrl: `${mediaBase}/thumbnail`,
    displayUrl: `${mediaBase}/display`,
  })
}

export interface GalleryBrowsePage {
  photos: SimpleV1PublicGalleryPhoto[]
  albums: GalleryBrowseAlbum[]
  locations: (string | null)[]
  nextCursor: string | null
}

export async function fetchGalleryBrowsePage(
  query: GalleryBrowseQuery,
  cursor: string | null,
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<GalleryBrowsePage> {
  const params = new URLSearchParams({ view: query.view })
  if (query.view === 'photos') {
    if (query.takenDate !== undefined) params.set('takenDate', query.takenDate)
    if (query.stadium !== undefined) params.set('stadium', query.stadium ?? '')
  }
  if (cursor !== null) params.set('cursor', cursor)
  const response = await request(`/api/gallery/photos?${params}`, { signal, headers: { accept: 'application/json' } })
  if (!response.ok) throw new Error('PUBLIC_GALLERY_REQUEST_FAILED')
  const payload: unknown = await response.json()
  const key = query.view
  if (!isExactObject(payload, [key, 'nextCursor']) || !Array.isArray(payload[key]) || payload[key].length > 50
    || !(payload.nextCursor === null || isSafeText(payload.nextCursor, 1600))
    || (payload.nextCursor !== null && (payload[key].length === 0 || payload.nextCursor === cursor))) {
    throw new Error('PUBLIC_GALLERY_INVALID_RESPONSE')
  }
  const page: GalleryBrowsePage = { photos: [], albums: [], locations: [], nextCursor: payload.nextCursor }
  if (key === 'photos') page.photos = payload[key].map(parsePhoto)
  if (key === 'albums') page.albums = payload[key].map(parseAlbum)
  if (key === 'locations') page.locations = payload[key].map((item: unknown) => {
    if (!isExactObject(item, ['stadium']) || !isNullableSafeText(item.stadium, 120)) {
      throw new Error('PUBLIC_GALLERY_INVALID_RESPONSE')
    }
    return item.stadium
  })
  return page
}

function parseAlbum(value: unknown): GalleryBrowseAlbum {
  if (!isExactObject(value, ['takenDate', 'stadium', 'count', 'coverPhotoId', 'coverVersion'])
    || typeof value.takenDate !== 'string' || !isCalendarDate(value.takenDate)
    || !isNullableSafeText(value.stadium, 120)
    || typeof value.coverPhotoId !== 'string' || !PHOTO_ID.test(value.coverPhotoId)
    || typeof value.coverVersion !== 'number' || !Number.isSafeInteger(value.coverVersion) || value.coverVersion < 1
    || typeof value.count !== 'number' || !Number.isSafeInteger(value.count) || value.count < 1) {
    throw new Error('PUBLIC_GALLERY_INVALID_RESPONSE')
  }
  return { takenDate: value.takenDate, stadium: value.stadium, count: value.count,
    coverPhotoId: value.coverPhotoId, coverVersion: value.coverVersion }
}

function isExactObject(value: unknown, expectedKeys: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value).sort()
  const expected = [...expectedKeys].sort()
  return keys.length === expected.length && keys.every((key, index) => key === expected[index])
}

function isSafeText(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value === value.trim() && value.length >= 1
    && value.length <= maximum && !/[\u0000-\u001f\u007f]/u.test(value)
}

function isNullableSafeText(value: unknown, maximum: number): value is string | null {
  return value === null || isSafeText(value, maximum)
}

function isCalendarDate(value: string): boolean {
  if (!CALENDAR_DATE.test(value)) return false
  const milliseconds = Date.parse(`${value}T00:00:00.000Z`)
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString().slice(0, 10) === value
}

function isTimestamp(value: string): boolean {
  if (!UTC_MILLISECONDS.test(value)) return false
  const milliseconds = Date.parse(value)
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value
}
