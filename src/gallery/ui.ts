import { GALLERY_FAN_MAX_PHOTOS, GALLERY_MAX_FILE_BYTES } from './policy.ts'

export const GALLERY_ACCEPTED_FILE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const

export interface GalleryUiFile {
  name: string
  size: number
  type: string
}

export type GalleryUiFileIssueCode = 'TOO_MANY_PHOTOS' | 'FILE_TOO_LARGE' | 'UNSUPPORTED_MEDIA_TYPE'

export interface GalleryUiFileIssue {
  fileName: string
  code: GalleryUiFileIssueCode
}

export function validateGalleryUiFiles(
  files: readonly GalleryUiFile[],
  existingCount: number,
  source: 'fan' | 'admin',
): GalleryUiFileIssue[] {
  const issues: GalleryUiFileIssue[] = []
  if (source === 'fan' && existingCount + files.length > GALLERY_FAN_MAX_PHOTOS) {
    issues.push({
      fileName: '',
      code: 'TOO_MANY_PHOTOS',

    })
  }
  for (const file of files) {
    if (file.size > GALLERY_MAX_FILE_BYTES) {
      issues.push({ fileName: file.name, code: 'FILE_TOO_LARGE' })
    }
    if (!GALLERY_ACCEPTED_FILE_TYPES.includes(file.type as (typeof GALLERY_ACCEPTED_FILE_TYPES)[number])) {
      issues.push({ fileName: file.name, code: 'UNSUPPORTED_MEDIA_TYPE' })
    }
  }
  return issues
}

export function formatGalleryFileSize(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

export function reorderGalleryItems<T>(items: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return [...items]
  const reordered = [...items]
  const [item] = reordered.splice(from, 1)
  reordered.splice(to, 0, item)
  return reordered
}

export function groupGalleryItemsByDate<T extends { takenDate: string }>(items: readonly T[]): Array<{
  takenDate: string
  items: T[]
}> {
  const groups = new Map<string, T[]>()
  for (const item of [...items].sort((a, b) => b.takenDate.localeCompare(a.takenDate))) {
    const group = groups.get(item.takenDate) ?? []
    group.push(item)
    groups.set(item.takenDate, group)
  }
  return [...groups].map(([takenDate, groupedItems]) => ({ takenDate, items: groupedItems }))
}
