import { createRemoteJWKSet, jwtVerify } from 'jose'
import type { GalleryPreviewEnv } from './env.ts'

export type GalleryDiagnosticIdentity = { email: string }

type AuthenticationResult =
  | { ok: true; identity: GalleryDiagnosticIdentity }
  | { ok: false; response: Response }

const jwksByIssuer = new Map<string, ReturnType<typeof createRemoteJWKSet>>()

export function diagnosticJson(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers)
  headers.set('content-type', 'application/json; charset=utf-8')
  headers.set('cache-control', 'no-store')
  headers.set('x-content-type-options', 'nosniff')
  headers.set('referrer-policy', 'no-referrer')
  return Response.json(data, { ...init, headers })
}

export function diagnosticError(code: string, status: number): Response {
  return diagnosticJson({ error: { code } }, { status })
}

export function diagnosticsAreEnabled(env: GalleryPreviewEnv): boolean {
  return env.GALLERY_DIAGNOSTICS_ENABLED?.trim() === 'true'
    && env.GALLERY_ENVIRONMENT?.trim() === 'preview-test'
}

export async function authenticateGalleryDiagnostic(
  request: Request,
  env: GalleryPreviewEnv,
): Promise<AuthenticationResult> {
  if (!diagnosticsAreEnabled(env)) {
    return { ok: false, response: diagnosticError('DIAGNOSTICS_DISABLED', 503) }
  }

  const issuer = normalizeIssuer(env.GALLERY_ACCESS_TEAM_DOMAIN?.trim() ?? '')
  const audience = env.GALLERY_ACCESS_AUD?.trim()
  const authorizedEmails = new Set(
    (env.GALLERY_ACCESS_ADMIN_EMAILS ?? '')
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  )
  if (!issuer || !audience || authorizedEmails.size === 0) {
    return { ok: false, response: diagnosticError('ACCESS_NOT_CONFIGURED', 503) }
  }

  const token = request.headers.get('Cf-Access-Jwt-Assertion')?.trim()
  if (!token) return { ok: false, response: diagnosticError('UNAUTHENTICATED', 401) }

  try {
    let jwks = jwksByIssuer.get(issuer)
    if (!jwks) {
      jwks = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`))
      jwksByIssuer.set(issuer, jwks)
    }
    const { payload } = await jwtVerify(token, jwks, {
      issuer,
      audience,
      algorithms: ['RS256'],
    })
    if (payload.type !== 'app' || typeof payload.email !== 'string') {
      return { ok: false, response: diagnosticError('ACCESS_TOKEN_INVALID', 401) }
    }
    const email = payload.email.trim().toLowerCase()
    if (!authorizedEmails.has(email)) {
      return { ok: false, response: diagnosticError('FORBIDDEN', 403) }
    }
    return { ok: true, identity: { email } }
  } catch {
    return { ok: false, response: diagnosticError('ACCESS_TOKEN_INVALID', 401) }
  }
}

function normalizeIssuer(value: string): string | null {
  try {
    const url = new URL(value)
    if (
      url.protocol !== 'https:'
      || !url.hostname.endsWith('.cloudflareaccess.com')
      || url.pathname !== '/'
      || url.port || url.username || url.password || url.search || url.hash
    ) return null
    return url.origin
  } catch {
    return null
  }
}
