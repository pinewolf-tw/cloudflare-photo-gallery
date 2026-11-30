const maximum = (value: number, ceiling: number) => {
  if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) throw new Error('Invalid gallery policy value')
  return value
}

// Set the same deployment profile for the client, Pages and image worker.
export const galleryConfig = {
  siteName: 'Photo Gallery',
  watermarkText: 'Photo Gallery',
  defaultLocale: 'en' as 'en' | 'zh-Hant' | 'ja',
  locations: [{name: 'Studio', aliases: ['Main studio']}, {name: 'City Park', aliases: ['City  Park']}] as readonly { name: string; aliases: readonly string[] }[],
  maxFileMiB: maximum(10, 10),
  maxPhotos: maximum(10, 10),
  maxSubmissionMiB: maximum(100, 100),
  rejectedRetentionDays: maximum(5, 3650),
}
if (galleryConfig.maxSubmissionMiB < galleryConfig.maxFileMiB || !galleryConfig.watermarkText.trim()) {
  throw new Error('Invalid gallery policy profile')
}
