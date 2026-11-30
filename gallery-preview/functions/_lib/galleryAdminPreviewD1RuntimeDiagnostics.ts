import type { GalleryPreviewEnv } from './env.ts'

export const GALLERY_ADMIN_PREVIEW_D1_RUNTIME_EXCEPTION_EVENT =
  'GALLERY_ADMIN_PREVIEW_D1_RUNTIME_EXCEPTION' as const

export const GALLERY_ADMIN_PREVIEW_D1_RUNTIME_EXCEPTION_CAPTURE_GATE =
  'initialize-run-v1' as const

const MAX_FIELD_LENGTH = 4096

export interface GalleryAdminPreviewD1RuntimeExceptionRecord {
  readonly event: typeof GALLERY_ADMIN_PREVIEW_D1_RUNTIME_EXCEPTION_EVENT
  readonly message: string | null
  readonly causeMessage: string | null
}

export type GalleryAdminPreviewD1RuntimeExceptionReporter = (cause: unknown) => void

export function createGalleryAdminPreviewD1RuntimeExceptionReporter(
  environment: Readonly<GalleryPreviewEnv>,
  writer: (record: Readonly<GalleryAdminPreviewD1RuntimeExceptionRecord>) => void,
): GalleryAdminPreviewD1RuntimeExceptionReporter | undefined {
  if (!galleryAdminPreviewD1RuntimeExceptionCaptureEnabled(environment)) return undefined

  return (cause) => {
    try {
      writer(Object.freeze({
        event: GALLERY_ADMIN_PREVIEW_D1_RUNTIME_EXCEPTION_EVENT,
        message: readBoundedOwnMessage(cause),
        causeMessage: readBoundedOwnMessage(readOwnCause(cause)),
      }))
    } catch {
      // Restricted diagnostics must never alter the fail-closed workflow result.
    }
  }
}

export function galleryAdminPreviewD1RuntimeExceptionCaptureEnabled(
  environment: Readonly<GalleryPreviewEnv>,
): boolean {
  try {
    return environment.GALLERY_ENVIRONMENT === 'preview-test'
      && environment.GALLERY_DIAGNOSTICS_ENABLED === 'true'
      && environment.GALLERY_D1_RUNTIME_EXCEPTION_CAPTURE
        === GALLERY_ADMIN_PREVIEW_D1_RUNTIME_EXCEPTION_CAPTURE_GATE
  } catch {
    return false
  }
}

function readOwnCause(value: unknown): unknown {
  return readOwnDataProperty(value, 'cause')
}

function readBoundedOwnMessage(value: unknown): string | null {
  const message = readOwnDataProperty(value, 'message')
  if (typeof message !== 'string') return null
  return message.length <= MAX_FIELD_LENGTH ? message : message.slice(0, MAX_FIELD_LENGTH)
}

function readOwnDataProperty(value: unknown, key: string): unknown {
  try {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return undefined
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key)
    return descriptor && 'value' in descriptor ? descriptor.value : undefined
  } catch {
    return undefined
  }
}
