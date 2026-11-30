import { GalleryService } from '../../../src/gallery/service.ts'
import type {
  GalleryServiceClock,
  GalleryServiceIds,
  GalleryTokenProvider,
} from '../../../src/gallery/serviceTypes.ts'
import { GalleryD1Repository } from '../../../functions/_lib/galleryD1Repository.ts'
import { isGalleryRuntimeEnvironment, type GalleryPreviewEnv } from './env.ts'
import { GalleryImageWorkerClient } from './galleryImageWorkerClient.ts'
import { GalleryR2Storage } from './galleryR2Storage.ts'

export type GalleryIdPrefix = Parameters<GalleryServiceIds['next']>[0]

const TOKEN_BYTE_LENGTH = 32
const TOKEN_HASH_DOMAIN = 'gallery-upload-token:v1\0'

export class GallerySystemClock implements GalleryServiceClock {
  now(): Date {
    return new Date()
  }
}

export class GalleryCryptoIds implements GalleryServiceIds {
  next(prefix: GalleryIdPrefix): string {
    return `${prefix}_${crypto.randomUUID()}`
  }
}

export class GalleryCryptoTokenProvider implements GalleryTokenProvider {
  create(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTE_LENGTH))
    const binary = String.fromCharCode(...bytes)
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
  }

  async hash(token: string): Promise<string> {
    const input = new TextEncoder().encode(`${TOKEN_HASH_DOMAIN}${token}`)
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input))
    const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
    return `sha256:v1:${hex}`
  }
}

export function assertGalleryPreviewBindings(env: GalleryPreviewEnv): void {
  if (!env || !isGalleryRuntimeEnvironment(env.GALLERY_ENVIRONMENT)) {
    throw new Error('Gallery runtime environment is not enabled.')
  }
  if (!env.GALLERY_DB
    || typeof env.GALLERY_DB.prepare !== 'function'
    || typeof env.GALLERY_DB.batch !== 'function') {
    throw new Error('Gallery Preview D1 binding is unavailable.')
  }
  if (!env.GALLERY_BUCKET
    || typeof env.GALLERY_BUCKET.put !== 'function'
    || typeof env.GALLERY_BUCKET.get !== 'function'
    || typeof env.GALLERY_BUCKET.delete !== 'function'
    || typeof env.GALLERY_BUCKET.head !== 'function') {
    throw new Error('Gallery Preview R2 binding is unavailable.')
  }
  if (!env.GALLERY_IMAGE_PROCESSOR
    || typeof env.GALLERY_IMAGE_PROCESSOR.fetch !== 'function') {
    throw new Error('Gallery Preview image processor binding is unavailable.')
  }
}

export function createGalleryPreviewService(env: GalleryPreviewEnv): GalleryService {
  assertGalleryPreviewBindings(env)

  const repository = new GalleryD1Repository(env.GALLERY_DB)
  const objects = new GalleryR2Storage(env.GALLERY_BUCKET)
  const imageClient = new GalleryImageWorkerClient(env.GALLERY_IMAGE_PROCESSOR)

  return new GalleryService({
    repository,
    objects,
    imageValidator: imageClient,
    imageProcessor: imageClient,
    clock: new GallerySystemClock(),
    ids: new GalleryCryptoIds(),
    tokens: new GalleryCryptoTokenProvider(),
  })
}
