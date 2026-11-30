import type {
  GalleryAllowedMimeType,
  GalleryDerivativeSpec,
  GalleryWatermarkConfig,
} from './types.ts'

export interface GalleryImageInput {
  bytes: ArrayBuffer
  declaredMimeType: string
  originalFilename: string
}

export interface GalleryValidatedImage {
  detectedMimeType: GalleryAllowedMimeType
  width: number
  height: number
  orientation: number
  isAnimated: false
  sha256: string
}

export interface GalleryProcessedImage {
  bytes: ArrayBuffer
  mimeType: 'image/webp'
  width: number
  height: number
}

export interface GalleryImageProcessingRequest {
  input: GalleryImageInput
  photographerName: string
  watermark: GalleryWatermarkConfig
  display: GalleryDerivativeSpec
  thumbnail: GalleryDerivativeSpec
}

export interface GalleryImageProcessingResult {
  source: GalleryValidatedImage
  metadataStripped: true
  watermarkText: string
  display: GalleryProcessedImage
  thumbnail: GalleryProcessedImage
}

export interface GalleryImageValidationRequest {
  requestId: string
  input: GalleryImageInput
}

export interface GalleryImageValidator {
  validate(request: Readonly<GalleryImageValidationRequest>): Promise<GalleryValidatedImage>
}

export interface GalleryImageProcessRequest {
  requestId: string
  input: GalleryImageInput
  photographerName: string
}

export interface GalleryImageDerivativeProcessor {
  process(request: Readonly<GalleryImageProcessRequest>): Promise<GalleryImageProcessingResult>
}

export interface GalleryImageProcessor {
  validate(input: GalleryImageInput): Promise<GalleryValidatedImage>
  stripMetadata(input: GalleryImageInput, validated: GalleryValidatedImage): Promise<GalleryImageInput>
  render(request: GalleryImageProcessingRequest): Promise<GalleryImageProcessingResult>
}
