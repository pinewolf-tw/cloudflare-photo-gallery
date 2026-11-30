import { galleryConfig } from './config.ts'

export const normalizeLocation = (location: string) => location.replaceAll('\u3000',' ').trim()
  .replace(/[A-Z]/g, (character) => character.toLowerCase())

export function canonicalLocation(location: string): string {
  const normalized = normalizeLocation(location)
  const canonical = galleryConfig.locations.find(({name, aliases}) =>
    [name, ...aliases].some((entry) => normalizeLocation(entry) === normalized))
  return canonical ? normalizeLocation(canonical.name) : normalized
}

export function galleryStadiumLabel(stadium: string | null): string {
  if (stadium === null) return 'Unspecified'
  return galleryConfig.locations.find(({name, aliases}) =>
    [name, ...aliases].some((entry) => canonicalLocation(entry) === canonicalLocation(stadium)))?.name ?? stadium
}

export type GalleryBrowseQuery =
  | { view: 'albums' | 'locations' }
  | { view: 'photos'; takenDate?: string; stadium?: string | null }

export interface GalleryBrowseAlbum {
  takenDate: string
  stadium: string | null
  count: number
  coverPhotoId: string
  coverVersion: number
}
