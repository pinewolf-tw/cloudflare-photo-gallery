import type { GalleryService, SimpleV1PublicPhotoMediaVariant } from '../../../src/gallery/service.ts'
import { galleryJsonError } from './galleryHttp.ts'

const PATH = /^\/gallery-media\/(photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/([1-9][0-9]*)\/(display|thumbnail)$/u

type PublicPhotoMediaService = Pick<GalleryService, 'getSimpleV1PublicPhotoMedia'>

export interface GalleryPublicPhotoMediaHandlerDependencies {
  readonly createService: () => PublicPhotoMediaService
}

export function createGalleryPublicPhotoMediaHandler(
  dependencies: Readonly<GalleryPublicPhotoMediaHandlerDependencies>,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    if (request.method !== 'GET') {
      return galleryJsonError('METHOD_NOT_ALLOWED', { status: 405, headers: { allow: 'GET' } })
    }
    const url = new URL(request.url)
    const match = PATH.exec(url.pathname)
    if (!match || url.search !== '' || request.headers.has('range')) {
      return galleryJsonError('INVALID_REQUEST', { status: 400 })
    }
    const version = Number(match[2])
    if (!Number.isSafeInteger(version)) return galleryJsonError('INVALID_REQUEST', { status: 400 })

    let service: PublicPhotoMediaService
    try {
      service = dependencies.createService()
    } catch {
      return galleryJsonError('INTERNAL_ERROR', { status: 503 })
    }

    try {
      const bytes = await service.getSimpleV1PublicPhotoMedia(
        match[1] as string,
        version,
        match[3] as SimpleV1PublicPhotoMediaVariant,
      )
      if (bytes === null) return galleryJsonError('INVALID_REQUEST', { status: 404 })
      if (!(bytes instanceof ArrayBuffer)) return galleryJsonError('INTERNAL_ERROR', { status: 503 })
      return new Response(bytes, {
        status: 200,
        headers: {
          'cache-control': 'no-store',
          'content-disposition': 'inline',
          'content-type': 'image/webp',
          'x-content-type-options': 'nosniff',
        },
      })
    } catch {
      return galleryJsonError('INTERNAL_ERROR', { status: 503 })
    }
  }
}
