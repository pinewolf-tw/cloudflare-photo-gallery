import { GALLERY_RATE_LIMIT_MANIFEST } from '../../../gallery-rate-limit-worker/src/galleryRateLimitPolicy.ts'

export type GalleryRateLimitAction = 'create-draft' | 'upload-attempt' | 'finalize-attempt'

export interface GalleryRateLimitRule {
  readonly windowSeconds: number
  readonly quota: number
}

export const GALLERY_RATE_LIMIT_POLICIES: Readonly<
  Record<GalleryRateLimitAction, readonly GalleryRateLimitRule[]>
> = Object.freeze(Object.fromEntries(Object.entries(GALLERY_RATE_LIMIT_MANIFEST.actions).map(
  ([action, policy]) => [action, Object.freeze([
    Object.freeze({ windowSeconds: policy.short.windowSeconds, quota: policy.short.quota }),
    Object.freeze({ windowSeconds: policy.long.windowSeconds, quota: policy.long.quota }),
  ])],
)) as Record<GalleryRateLimitAction, readonly GalleryRateLimitRule[]>)

export interface GalleryRateLimitBucket {
  readonly bucketStartEpochSeconds: number
  readonly bucketEndEpochSeconds: number
  readonly retryAfterSeconds: number
  readonly quota: number
}

export function getGalleryRateLimitPolicy(action: string): readonly GalleryRateLimitRule[] {
  if (!isGalleryRateLimitAction(action)) throw new TypeError('Invalid Gallery rate limit action.')
  return GALLERY_RATE_LIMIT_POLICIES[action]
}

export function calculateGalleryRateLimitBucket(
  now: Date | number,
  rule: Readonly<GalleryRateLimitRule>,
): GalleryRateLimitBucket {
  const epochMilliseconds = now instanceof Date ? now.getTime() : now
  if (!Number.isFinite(epochMilliseconds) || epochMilliseconds < 0) {
    throw new TypeError('Invalid Gallery rate limit time.')
  }
  if (!Number.isSafeInteger(rule.windowSeconds) || rule.windowSeconds <= 0
    || !Number.isSafeInteger(rule.quota) || rule.quota <= 0) {
    throw new TypeError('Invalid Gallery rate limit policy.')
  }

  const epochSeconds = Math.floor(epochMilliseconds / 1_000)
  const bucketStartEpochSeconds = Math.floor(epochSeconds / rule.windowSeconds) * rule.windowSeconds
  const bucketEndEpochSeconds = bucketStartEpochSeconds + rule.windowSeconds
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((bucketEndEpochSeconds * 1_000 - epochMilliseconds) / 1_000),
  )
  return { bucketStartEpochSeconds, bucketEndEpochSeconds, retryAfterSeconds, quota: rule.quota }
}

function isGalleryRateLimitAction(value: string): value is GalleryRateLimitAction {
  return value === 'create-draft' || value === 'upload-attempt' || value === 'finalize-attempt'
}
