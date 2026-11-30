import type { GalleryObjectStorage } from '../../../src/gallery/serviceTypes.ts'

export class GalleryR2Storage implements GalleryObjectStorage {
  private readonly bucket: R2Bucket

  constructor(bucket: R2Bucket) {
    this.bucket = bucket
  }

  async put(
    key: string,
    bytes: ArrayBuffer,
    metadata?: Readonly<Record<string, string>>,
  ): Promise<void> {
    await this.bucket.put(key, bytes, {
      customMetadata: metadata ? { ...metadata } : undefined,
    })
  }

  async get(key: string): Promise<ArrayBuffer | null> {
    const object = await this.bucket.get(key)

    if (!object) {
      return null
    }

    return object.arrayBuffer()
  }

  async delete(key: string): Promise<void> {
    await this.bucket.delete(key)
  }

  async has(key: string): Promise<boolean> {
    const object = await this.bucket.head(key)
    return object !== null
  }
}
