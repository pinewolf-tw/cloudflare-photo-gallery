const DEFAULT_DOMAIN_SEPARATOR = 'gallery-rate-limit:v1'
const SECRET_MIN_LENGTH = 32
const SECRET_MAX_LENGTH = 256
const DOMAIN_SEPARATOR_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/u

export type GalleryClientFingerprintErrorCode =
  | 'INVALID_TRUSTED_IP'
  | 'INVALID_FINGERPRINT_SECRET'
  | 'INVALID_DOMAIN_SEPARATOR'

export class GalleryClientFingerprintError extends Error {
  readonly code: GalleryClientFingerprintErrorCode

  constructor(code: GalleryClientFingerprintErrorCode) {
    super('Gallery client fingerprint validation failed.')
    this.name = 'GalleryClientFingerprintError'
    this.code = code
  }
}

export interface GalleryClientFingerprintInput {
  // The caller, not this utility, is responsible for establishing that this
  // value came from a trusted Cloudflare request boundary.
  readonly trustedCloudflareIpHeader: string | null | undefined
  readonly secret: string | null | undefined
  readonly domainSeparator?: string
}

export async function createGalleryClientFingerprint(
  input: Readonly<GalleryClientFingerprintInput>,
): Promise<string> {
  const canonicalIp = canonicalizeTrustedIp(input.trustedCloudflareIpHeader)
  const secret = input.secret
  if (typeof secret !== 'string'
    || secret.length < SECRET_MIN_LENGTH
    || secret.length > SECRET_MAX_LENGTH
    || !/^[\x21-\x7e]+$/u.test(secret)) {
    throw new GalleryClientFingerprintError('INVALID_FINGERPRINT_SECRET')
  }
  const domainSeparator = input.domainSeparator ?? DEFAULT_DOMAIN_SEPARATOR
  if (!DOMAIN_SEPARATOR_PATTERN.test(domainSeparator)) {
    throw new GalleryClientFingerprintError('INVALID_DOMAIN_SEPARATOR')
  }

  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`${domainSeparator}\0${canonicalIp}`),
  )
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function canonicalizeTrustedIp(value: string | null | undefined): string {
  if (typeof value !== 'string'
    || value.length === 0
    || value !== value.trim()
    || value.includes(',')
    || /[\u0000-\u0020\u007f]/u.test(value)) {
    throw new GalleryClientFingerprintError('INVALID_TRUSTED_IP')
  }

  const ipv4 = canonicalizeIpv4(value)
  if (ipv4 !== null) return ipv4
  if (!value.includes(':') || value.includes('%') || value.includes('[') || value.includes(']')) {
    throw new GalleryClientFingerprintError('INVALID_TRUSTED_IP')
  }

  // WHATWG URL parsing provides standards-based IPv6 validation and canonical
  // zero compression. This avoids pretending that an IPv6 regex is complete.
  try {
    const hostname = new URL(`http://[${value}]/`).hostname
    if (!hostname.startsWith('[') || !hostname.endsWith(']')) throw new Error('Not IPv6.')
    const canonical = hostname.slice(1, -1).toLowerCase()
    if (!canonical.includes(':')) throw new Error('Not IPv6.')
    return canonical
  } catch {
    throw new GalleryClientFingerprintError('INVALID_TRUSTED_IP')
  }
}

function canonicalizeIpv4(value: string): string | null {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(value)) return null
  const parts = value.split('.')
  if (parts.some((part) => (part.length > 1 && part.startsWith('0')) || Number(part) > 255)) {
    throw new GalleryClientFingerprintError('INVALID_TRUSTED_IP')
  }
  return parts.map((part) => String(Number(part))).join('.')
}
