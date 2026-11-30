import type { GalleryService, SimpleV1PublicPhotoMetadata } from '../../../src/gallery/service.ts'
import { galleryJsonError } from './galleryHttp.ts'

const PATH = '/api/gallery/photos'
const DEFAULT_LIMIT = 20
const MAX_LIMIT = 50
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/u

type PublicPhotoListService = Pick<GalleryService, 'listSimpleV1PublicPhotos'>

export interface GalleryPublicPhotosHandlerDependencies {
  readonly createService: () => PublicPhotoListService
}

export function createGalleryPublicPhotosHandler(
  dependencies: Readonly<GalleryPublicPhotosHandlerDependencies>,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    if (request.method !== 'GET') return galleryJsonError('METHOD_NOT_ALLOWED', { status: 405 })
    const url = new URL(request.url)
    if (url.pathname !== PATH) return galleryJsonError('INVALID_REQUEST', { status: 400 })

    const entries = [...url.searchParams.entries()]
    if (entries.some(([key]) => key !== 'limit') || url.searchParams.getAll('limit').length > 1) {
      return galleryJsonError('INVALID_REQUEST', { status: 400 })
    }
    const rawLimit = url.searchParams.get('limit')
    const limit = rawLimit === null ? DEFAULT_LIMIT : parseLimit(rawLimit)
    if (limit === null) return galleryJsonError('INVALID_REQUEST', { status: 400 })

    try {
      const service = dependencies.createService()
      const photos = validatePhotos(await service.listSimpleV1PublicPhotos(limit), limit)
      return new Response(JSON.stringify({ photos }), {
        status: 200,
        headers: {
          'cache-control': 'no-store',
          'content-type': 'application/json; charset=utf-8',
          'x-content-type-options': 'nosniff',
        },
      })
    } catch {
      return galleryJsonError('INTERNAL_ERROR', { status: 503 })
    }
  }
}

function parseLimit(value: string): number | null {
  if (!/^[1-9][0-9]*$/u.test(value)) return null
  const limit = Number(value)
  return Number.isSafeInteger(limit) && limit <= MAX_LIMIT ? limit : null
}

function validatePhotos(value: unknown, limit: number): SimpleV1PublicPhotoMetadata[] {
  if (!Array.isArray(value) || value.length > limit) throw new Error('Invalid public photo list.')
  return value.map((photo) => {
    if (photo === null || typeof photo !== 'object' || Array.isArray(photo)) throw new Error('Invalid public photo.')
    const candidate = photo as Record<string, unknown>
    if (!isSafeText(candidate.photoId, 128)
      || !isCalendarDate(candidate.takenDate)
      || !isSafeText(candidate.photographerName, 100)
      || !isNullableText(candidate.stadium, 120)
      || !isNullableText(candidate.description, 1000)
      || !isTimestamp(candidate.publishedAt)
      || !Number.isSafeInteger(candidate.activeVersion)
      || (candidate.activeVersion as number) < 1) throw new Error('Invalid public photo.')
    return {
      photoId: candidate.photoId,
      takenDate: candidate.takenDate,
      photographerName: candidate.photographerName,
      stadium: candidate.stadium,
      description: candidate.description,
      publishedAt: candidate.publishedAt,
      activeVersion: candidate.activeVersion,
    } as SimpleV1PublicPhotoMetadata
  })
}

function isSafeText(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value === value.trim() && value.length >= 1
    && value.length <= maximum && !/[\u0000-\u001f\u007f]/u.test(value)
}

function isNullableText(value: unknown, maximum: number): value is string | null {
  return value === null || isSafeText(value, maximum)
}

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !CALENDAR_DATE.test(value)) return false
  const timestamp = Date.parse(`${value}T00:00:00.000Z`)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !UTC_MILLISECONDS.test(value)) return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}
