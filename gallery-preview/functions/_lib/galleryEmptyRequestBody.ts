const EMPTY_BODY_READ_TIMEOUT_MS = 250

export async function hasVerifiedEmptyRequestBody(request: Request): Promise<boolean> {
  if (request.headers.has('content-type')) return false
  const contentLength = request.headers.get('content-length')
  if (contentLength !== null && contentLength !== '0') return false
  if (request.body === null) return true

  const reader = request.body.getReader()
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  let readSettled = false
  try {
    const outcome = await Promise.race([
      reader.read().then((result) => {
        readSettled = true
        return { kind: 'read' as const, result }
      }),
      new Promise<{ readonly kind: 'timeout' }>((resolve) => {
        timeoutId = setTimeout(() => resolve({ kind: 'timeout' }), EMPTY_BODY_READ_TIMEOUT_MS)
      }),
    ])
    return outcome.kind === 'read' && outcome.result.done === true
  } catch {
    return false
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId)
    if (!readSettled) {
      try {
        void reader.cancel().catch(() => undefined)
      } catch {
        // The request remains invalid if cancellation itself is unavailable.
      }
    } else {
      try {
        reader.releaseLock()
      } catch {
        // The body has already been classified; lock cleanup cannot make it valid.
      }
    }
  }
}
