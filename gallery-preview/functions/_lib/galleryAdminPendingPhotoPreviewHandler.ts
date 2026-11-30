import {
  GALLERY_ADMIN_PREVIEW_MAX_BYTES,
  isCanonicalGalleryPhotoId,
  isGalleryAdminPreviewReady,
  type GalleryAdminPreviewMetadataRow,
} from './galleryAdminPreviewModel.ts'
import type {
  GalleryAdminPreviewReader,
  GetReadyPreviewForAdminResult,
} from './galleryAdminPreviewRepository.ts'
import { authenticateGalleryAdmin } from './galleryAdminAccess.ts'
import type { GalleryPreviewEnv } from './env.ts'
import { galleryJsonError } from './galleryHttp.ts'

export interface GalleryAdminPendingPhotoPreviewStorage {
  get(key: string): Promise<ArrayBuffer | null>
}

export interface GalleryAdminPendingPhotoPreviewHandlerDependencies {
  readonly environment: Readonly<GalleryPreviewEnv>
  readonly createRepository: () => GalleryAdminPreviewReader
  readonly createStorage: () => GalleryAdminPendingPhotoPreviewStorage
}

const PATH = /^\/api\/admin\/gallery\/photos\/(photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/preview$/u

export function createGalleryAdminPendingPhotoPreviewHandler(
  dependencies: Readonly<GalleryAdminPendingPhotoPreviewHandlerDependencies>,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    let authentication
    try {
      authentication = await authenticateGalleryAdmin(request, dependencies.environment)
    } catch {
      return error('INTERNAL_ERROR', 503)
    }
    if (!authentication.ok) return privateNoStore(authentication.response)

    if (request.method !== 'GET') {
      return error('METHOD_NOT_ALLOWED', 405, { allow: 'GET' })
    }
    const url = new URL(request.url)
    const match = PATH.exec(url.pathname)
    if (!match || url.search !== '' || request.headers.has('range')) {
      return error('INVALID_REQUEST', 400)
    }
    const photoId = match[1] as string
    if (!isCanonicalGalleryPhotoId(photoId)) return error('INVALID_REQUEST', 400)

    let repository: GalleryAdminPreviewReader
    let storage: GalleryAdminPendingPhotoPreviewStorage
    try {
      repository = dependencies.createRepository()
      storage = dependencies.createStorage()
    } catch {
      return error('INTERNAL_ERROR', 503)
    }

    try {
      const before = await repository.getReadyPreviewForAdmin(photoId)
      const authorized = readySnapshot(before, photoId)
      if (authorized === null) return error('INVALID_REQUEST', 404)

      const bytes = await storage.get(authorized.preview.objectKey)
      if (bytes === null) return error('INTERNAL_ERROR', 503)
      if (!(bytes instanceof ArrayBuffer)
        || bytes.byteLength !== authorized.preview.byteLength
        || bytes.byteLength < 12
        || bytes.byteLength > GALLERY_ADMIN_PREVIEW_MAX_BYTES
        || !hasWebPMagic(bytes)) {
        return error('INTERNAL_ERROR', 503)
      }

      const after = await repository.getReadyPreviewForAdmin(photoId)
      const reauthorized = readySnapshot(after, photoId)
      if (reauthorized === null || !sameAuthorization(authorized, reauthorized)) {
        return error('INVALID_REQUEST', 404)
      }

      return new Response(bytes, {
        status: 200,
        headers: {
          'cache-control': 'private, no-store',
          'content-disposition': 'inline',
          'content-security-policy': 'sandbox',
          'content-type': 'image/webp',
          'x-content-type-options': 'nosniff',
        },
      })
    } catch {
      return error('INTERNAL_ERROR', 503)
    }
  }
}

interface ReadySnapshot {
  readonly revision: number
  readonly preview: GalleryAdminPreviewMetadataRow & {
    readonly attemptId: string
    readonly objectKey: string
    readonly byteLength: number
  }
}

function readySnapshot(
  result: GetReadyPreviewForAdminResult,
  photoId: string,
): ReadySnapshot | null {
  if (!isPlainRecord(result)) throw new TypeError('Invalid preview read result.')
  if (result.kind === 'NOT_FOUND_OR_NOT_ELIGIBLE') {
    if (Reflect.ownKeys(result).length !== 1) throw new TypeError('Invalid preview read result.')
    return null
  }
  if (result.kind !== 'FOUND'
    || Reflect.ownKeys(result).length !== 3
    || !Number.isSafeInteger(result.revision)
    || result.revision < 0
    || !isGalleryAdminPreviewReady(result.preview)
    || result.preview.photoId !== photoId
    || typeof result.preview.attemptId !== 'string'
    || typeof result.preview.objectKey !== 'string'
    || typeof result.preview.byteLength !== 'number') {
    throw new TypeError('Invalid preview read result.')
  }
  return result as ReadySnapshot
}

function sameAuthorization(before: ReadySnapshot, after: ReadySnapshot): boolean {
  return before.revision === after.revision
    && before.preview.photoId === after.preview.photoId
    && before.preview.version === after.preview.version
    && before.preview.attemptId === after.preview.attemptId
    && before.preview.objectKey === after.preview.objectKey
    && before.preview.byteLength === after.preview.byteLength
}

function hasWebPMagic(bytes: ArrayBuffer): boolean {
  const view = new Uint8Array(bytes, 0, 12)
  return view[0] === 0x52 && view[1] === 0x49 && view[2] === 0x46 && view[3] === 0x46
    && view[8] === 0x57 && view[9] === 0x45 && view[10] === 0x42 && view[11] === 0x50
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function error(code: string, status: number, headers?: HeadersInit): Response {
  return privateNoStore(galleryJsonError(code, { status, headers }))
}

function privateNoStore(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set('cache-control', 'private, no-store')
  return new Response(response.body, { status: response.status, headers })
}
