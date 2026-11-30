import { createRemoteJWKSet, jwtVerify } from 'jose'
import type { GalleryPreviewEnv } from './env.ts'

export interface GalleryAdminIdentity {
  readonly email: string
}

export type GalleryAdminAuthenticationResult =
  | { readonly ok: true; readonly identity: GalleryAdminIdentity }
  | { readonly ok: false; readonly response: Response }

const jwksByIssuer = new Map<string, ReturnType<typeof createRemoteJWKSet>>()
const EMAIL_PATTERN = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/u

export async function authenticateGalleryAdmin(
  request: Request,
  env: Readonly<GalleryPreviewEnv>,
): Promise<GalleryAdminAuthenticationResult> {
  const issuer = normalizeIssuer(env.GALLERY_ACCESS_TEAM_DOMAIN?.trim() ?? '')
  const audience = env.GALLERY_ACCESS_AUD?.trim()
  const authorizedEmails = parseAuthorizedEmails(env.GALLERY_ACCESS_ADMIN_EMAILS)
  if (!issuer || !audience || authorizedEmails.size === 0) {
    return failure('ACCESS_NOT_CONFIGURED', 503)
  }

  const token = request.headers.get('Cf-Access-Jwt-Assertion')?.trim()
  if (!token || token.includes(',')) return failure('UNAUTHENTICATED', 401)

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
      requiredClaims: ['exp'],
    })
    if (!hasOnlyExpectedAudience(payload.aud, audience)) {
      return failure('ACCESS_TOKEN_INVALID', 401)
    }
    if (payload.type !== 'app' || typeof payload.email !== 'string') {
      return failure('ACCESS_TOKEN_INVALID', 401)
    }
    const email = normalizeEmail(payload.email)
    if (email === null) return failure('ACCESS_TOKEN_INVALID', 401)
    if (!authorizedEmails.has(email)) return failure('FORBIDDEN', 403)
    return { ok: true, identity: { email } }
  } catch {
    return failure('ACCESS_TOKEN_INVALID', 401)
  }
}

function hasOnlyExpectedAudience(value: unknown, expected: string): boolean {
  return value === expected
    || (Array.isArray(value) && value.length === 1 && value[0] === expected)
}

function parseAuthorizedEmails(value: string | undefined): Set<string> {
  const emails = new Set<string>()
  for (const candidate of (value ?? '').split(',')) {
    const email = normalizeEmail(candidate)
    if (email !== null) emails.add(email)
  }
  return emails
}

function normalizeEmail(value: string): string | null {
  const email = value.trim().toLowerCase()
  const separator = email.indexOf('@')
  return email.length <= 254
    && separator > 0
    && separator <= 64
    && EMAIL_PATTERN.test(email)
    ? email
    : null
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

function failure(code: string, status: number): GalleryAdminAuthenticationResult {
  const headers = {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  }
  return {
    ok: false,
    response: Response.json({ error: { code } }, { status, headers }),
  }
}
