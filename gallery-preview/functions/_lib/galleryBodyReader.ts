export type GalleryBodyReadErrorCode =
  | 'INVALID_CONTENT_LENGTH'
  | 'BODY_TOO_LARGE'
  | 'BODY_READ_FAILED'
  | 'BODY_LENGTH_MISMATCH'

export class GalleryBodyReadError extends Error {
  readonly code: GalleryBodyReadErrorCode

  constructor(code: GalleryBodyReadErrorCode) {
    super('Gallery request body validation failed.')
    this.name = 'GalleryBodyReadError'
    this.code = code
  }
}

export async function readGalleryRequestBody(
  request: Request,
  maximumBytes: number,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) {
    throw new TypeError('maximumBytes must be a non-negative safe integer.')
  }

  const declaredLength = parseContentLength(request.headers.get('content-length'))
  if (declaredLength !== null && declaredLength > maximumBytes) {
    throw new GalleryBodyReadError('BODY_TOO_LARGE')
  }
  if (request.body === null) {
    if (declaredLength !== null && declaredLength !== 0) {
      throw new GalleryBodyReadError('BODY_LENGTH_MISMATCH')
    }
    return new Uint8Array()
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const item = await reader.read()
      if (item.done) break
      if (item.value.byteLength > maximumBytes - total) {
        await cancelQuietly(reader)
        throw new GalleryBodyReadError('BODY_TOO_LARGE')
      }
      total += item.value.byteLength
      chunks.push(item.value)
    }
  } catch (error) {
    if (error instanceof GalleryBodyReadError) throw error
    await cancelQuietly(reader)
    throw new GalleryBodyReadError('BODY_READ_FAILED')
  } finally {
    reader.releaseLock()
  }

  if (declaredLength !== null && total !== declaredLength) {
    throw new GalleryBodyReadError('BODY_LENGTH_MISMATCH')
  }
  if (chunks.length === 0) return new Uint8Array()
  if (chunks.length === 1) return chunks[0] as Uint8Array

  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

function parseContentLength(value: string | null): number | null {
  if (value === null) return null
  if (!/^(?:0|[1-9]\d*)$/.test(value)) {
    throw new GalleryBodyReadError('INVALID_CONTENT_LENGTH')
  }
  const length = Number(value)
  if (!Number.isSafeInteger(length)) {
    throw new GalleryBodyReadError('INVALID_CONTENT_LENGTH')
  }
  return length
}

async function cancelQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel()
  } catch {
    // Cancellation is best effort after the request has already failed closed.
  }
}
