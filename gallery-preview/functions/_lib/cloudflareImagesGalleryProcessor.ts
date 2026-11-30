import type {
  GalleryImageInput,
  GalleryImageProcessingRequest,
  GalleryImageProcessingResult,
  GalleryImageProcessor,
  GalleryProcessedImage,
  GalleryValidatedImage,
} from '../../../src/gallery/imageProcessor.ts'
import { formatGalleryWatermark } from '../../../src/gallery/policy.ts'
import type { GalleryWatermarkConfig } from '../../../src/gallery/types.ts'
import {
  GalleryImageHeaderInspectionError,
  inspectGalleryImageHeaders,
} from './galleryImageHeaderInspector.ts'
import { stripGalleryWebPMetadata } from './galleryWebPMetadata.ts'

const MAX_WATERMARK_LINES = 12

export interface CloudflareImagesGalleryProcessorOptions {
  watermarkFontUrl: string
  webpQuality?: number
  validationProbePixels?: number
}

export const CLOUDFLARE_IMAGES_MOCK_LIMITATIONS = [
  'A mock cannot prove that Cloudflare decoded the complete source image.',
  'A mock cannot prove that EXIF orientation was applied to pixels.',
  'A mock cannot prove that output metadata was removed.',
  'A mock cannot prove that the configured font renders CJK or copyright glyphs.',
] as const

export class CloudflareImagesGalleryProcessorError extends Error {
  readonly code: string

  constructor(code: string, message: string, options: ErrorOptions = {}) {
    super(message, options)
    this.name = 'CloudflareImagesGalleryProcessorError'
    this.code = code
  }
}

export class CloudflareImagesGalleryProcessor implements GalleryImageProcessor {
  private readonly images: ImagesBinding
  private readonly watermarkFontUrl: string
  private readonly webpQuality: number
  private readonly validationProbePixels: number

  constructor(images: ImagesBinding, options: Readonly<CloudflareImagesGalleryProcessorOptions>) {
    if (!images || typeof images.input !== 'function' || typeof images.text !== 'function') {
      throw new TypeError('A Cloudflare Images binding is required.')
    }
    this.watermarkFontUrl = validateFixedFontUrl(options.watermarkFontUrl)
    this.webpQuality = validateIntegerRange(options.webpQuality ?? 85, 1, 100, 'webpQuality')
    this.validationProbePixels = validateIntegerRange(
      options.validationProbePixels ?? 2,
      1,
      16,
      'validationProbePixels',
    )
    this.images = images
  }

  async validate(input: GalleryImageInput): Promise<GalleryValidatedImage> {
    const inspected = await inspectInput(input)
    await this.transformToVerifiedWebP(
      input.bytes,
      {
        width: this.validationProbePixels,
        height: this.validationProbePixels,
        fit: 'scale-down',
      },
      'VALIDATION_DECODE_FAILED',
    )
    return {
      detectedMimeType: inspected.detectedMimeType,
      width: inspected.width,
      height: inspected.height,
      orientation: inspected.orientation,
      isAnimated: false,
      sha256: inspected.sha256,
    }
  }

  async stripMetadata(
    input: GalleryImageInput,
    validated: GalleryValidatedImage,
  ): Promise<GalleryImageInput> {
    const inspected = await inspectInput(input)
    if (
      inspected.sha256 !== validated.sha256
      || inspected.detectedMimeType !== validated.detectedMimeType
      || inspected.width !== validated.width
      || inspected.height !== validated.height
      || inspected.orientation !== validated.orientation
    ) {
      throw new CloudflareImagesGalleryProcessorError(
        'VALIDATION_RESULT_MISMATCH',
        'The source bytes do not match the supplied validation result.',
      )
    }

    const canonical = await this.transformToVerifiedWebP(
      input.bytes,
      { fit: 'scale-down' },
      'METADATA_STRIP_FAILED',
    )
    return {
      bytes: stripGalleryWebPMetadata(canonical.bytes),
      declaredMimeType: 'image/webp',
      originalFilename: 'metadata-stripped.webp',
    }
  }

  async render(request: GalleryImageProcessingRequest): Promise<GalleryImageProcessingResult> {
    const inspected = await inspectInput(request.input)
    if (inspected.detectedMimeType !== 'image/webp') {
      throw new CloudflareImagesGalleryProcessorError(
        'CANONICAL_WEBP_REQUIRED',
        'Rendering requires a metadata-stripped WebP input.',
      )
    }
    const watermarkText = formatGalleryWatermark(request.photographerName, request.watermark)
    const display = await this.renderDerivative(
      request.input.bytes,
      inspected.width,
      inspected.height,
      request.display.maxLongestEdge,
      watermarkText,
      request.watermark,
      'DISPLAY_RENDER_FAILED',
    )
    const thumbnail = await this.renderDerivative(
      request.input.bytes,
      inspected.width,
      inspected.height,
      request.thumbnail.maxLongestEdge,
      watermarkText,
      request.watermark,
      'THUMBNAIL_RENDER_FAILED',
    )
    return {
      source: {
        detectedMimeType: 'image/webp',
        width: inspected.width,
        height: inspected.height,
        orientation: inspected.orientation,
        isAnimated: false,
        sha256: inspected.sha256,
      },
      metadataStripped: true,
      watermarkText,
      display,
      thumbnail,
    }
  }

  private async transformToVerifiedWebP(
    bytes: ArrayBuffer,
    transform: ImageTransform,
    errorCode: string,
  ): Promise<{ bytes: ArrayBuffer; width: number; height: number }> {
    try {
      const result = await this.images
        .input(toStream(bytes))
        .transform(transform)
        .output({ format: 'image/webp', quality: this.webpQuality, anim: false })
      if (normalizeContentType(result.contentType()) !== 'image/webp') {
        throw new Error('Cloudflare Images returned a non-WebP content type.')
      }
      const output = await readStreamCompletely(result.image())
      if (output.byteLength === 0) throw new Error('Cloudflare Images returned an empty image.')
      const inspected = await inspectGalleryImageHeaders(output)
      if (inspected.detectedMimeType !== 'image/webp' || inspected.isAnimated !== false) {
        throw new Error('Cloudflare Images returned an invalid WebP derivative.')
      }
      return { bytes: output, width: inspected.width, height: inspected.height }
    } catch (cause) {
      if (cause instanceof CloudflareImagesGalleryProcessorError) throw cause
      throw new CloudflareImagesGalleryProcessorError(
        errorCode,
        'Cloudflare Images did not produce a verified WebP output.',
        { cause },
      )
    }
  }

  private async renderDerivative(
    bytes: ArrayBuffer,
    sourceWidth: number,
    sourceHeight: number,
    maxLongestEdge: number,
    watermarkText: string,
    watermark: GalleryWatermarkConfig,
    errorCode: string,
  ): Promise<GalleryProcessedImage> {
    const edge = validateIntegerRange(maxLongestEdge, 1, 12_000, 'maxLongestEdge')
    const outputSize = scaleDown(sourceWidth, sourceHeight, edge)
    try {
      const typography = planWatermarkTypography(watermarkText, outputSize.width, outputSize.height, watermark)
      const font = { url: this.watermarkFontUrl }
      const shadows = typography.lines.map((line) => this.images
        .text(line, { font, color: watermark.shadow.color, size: typography.fontSize })
        .transform({ blur: Math.max(0, typography.shadowBlur) }))
      const foregrounds = typography.lines.map((line) => this.images.text(line, {
          font,
          color: 'rgba(255, 255, 255, 1)',
          size: typography.fontSize,
        }))
      let transformed = this.images
        .input(toStream(bytes))
        .transform({ width: edge, height: edge, fit: 'scale-down' })

      const foregroundRight = typography.margin + typography.edgeSafetyPadding
      for (let lineIndex = 0; lineIndex < typography.lines.length; lineIndex++) {
        const indexFromBottom = typography.lines.length - 1 - lineIndex
        const foregroundBottom = typography.margin
          + typography.edgeSafetyPadding
          + (indexFromBottom * typography.lineAdvance)
        transformed = transformed.draw(shadows[lineIndex] as ImageTransformer, {
          right: foregroundRight - typography.shadowOffset,
          bottom: foregroundBottom - typography.shadowOffset,
          opacity: Math.min(1, watermark.opacity + 0.18),
        })
      }
      for (let lineIndex = 0; lineIndex < typography.lines.length; lineIndex++) {
        const indexFromBottom = typography.lines.length - 1 - lineIndex
        const foregroundBottom = typography.margin
          + typography.edgeSafetyPadding
          + (indexFromBottom * typography.lineAdvance)
        transformed = transformed.draw(foregrounds[lineIndex] as ImageTransformer, {
          right: foregroundRight,
          bottom: foregroundBottom,
          opacity: watermark.opacity,
        })
      }
      const result = await transformed.output({ format: 'image/webp', quality: this.webpQuality, anim: false })
      if (normalizeContentType(result.contentType()) !== 'image/webp') throw new Error('Unexpected derivative content type.')
      const output = await readStreamCompletely(result.image())
      if (output.byteLength === 0) throw new Error('The derivative is empty.')
      const inspected = await inspectGalleryImageHeaders(output)
      if (
        inspected.detectedMimeType !== 'image/webp'
        || inspected.width > edge
        || inspected.height > edge
      ) {
        throw new Error('The derivative dimensions or format are invalid.')
      }
      return {
        bytes: stripGalleryWebPMetadata(output),
        mimeType: 'image/webp',
        width: inspected.width,
        height: inspected.height,
      }
    } catch (cause) {
      throw new CloudflareImagesGalleryProcessorError(
        errorCode,
        'Cloudflare Images derivative rendering failed.',
        { cause },
      )
    }
  }
}

async function inspectInput(input: GalleryImageInput) {
  try {
    const inspected = await inspectGalleryImageHeaders(input.bytes)
    if (inspected.detectedMimeType !== input.declaredMimeType) {
      throw new CloudflareImagesGalleryProcessorError(
        'DECLARED_MIME_MISMATCH',
        'The declared MIME type does not match the source bytes.',
      )
    }
    return inspected
  } catch (cause) {
    if (cause instanceof CloudflareImagesGalleryProcessorError) throw cause
    if (cause instanceof GalleryImageHeaderInspectionError) {
      throw new CloudflareImagesGalleryProcessorError(
        'HEADER_INSPECTION_FAILED',
        'The source image failed header and container inspection.',
        { cause },
      )
    }
    throw cause
  }
}

function toStream(bytes: ArrayBuffer): ReadableStream<Uint8Array> {
  const copy = new Uint8Array(bytes.slice(0))
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(copy)
      controller.close()
    },
  })
}

async function readStreamCompletely(stream: ReadableStream<Uint8Array>): Promise<ArrayBuffer> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const item = await reader.read()
    if (item.done) break
    total += item.value.byteLength
    if (!Number.isSafeInteger(total) || total > 20 * 1024 * 1024) {
      await reader.cancel('Image output exceeded the local safety limit.')
      throw new Error('Image output exceeded the local safety limit.')
    }
    chunks.push(item.value)
  }
  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output.buffer
}

function validateFixedFontUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new TypeError('watermarkFontUrl must be an absolute HTTPS URL.')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new TypeError('watermarkFontUrl must be a credential-free HTTPS URL without a fragment.')
  }
  if (!/\.(?:ttf|otf|woff2?)(?:$|\?)/i.test(`${url.pathname}${url.search}`)) {
    throw new TypeError('watermarkFontUrl must reference a supported font file.')
  }
  return url.toString()
}

function validateIntegerRange(value: number, minimum: number, maximum: number, name: string): number {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`${name} must be an integer between ${minimum} and ${maximum}.`)
  }
  return value
}

function normalizeContentType(value: string): string {
  return value.split(';', 1)[0]?.trim().toLowerCase() ?? ''
}

function scaleDown(width: number, height: number, maximum: number): { width: number; height: number } {
  const ratio = Math.min(1, maximum / Math.max(width, height))
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
  }
}

function planWatermarkTypography(
  text: string,
  width: number,
  height: number,
  config: GalleryWatermarkConfig,
): {
  lines: string[]
  fontSize: number
  margin: number
  edgeSafetyPadding: number
  lineAdvance: number
  shadowOffset: number
  shadowBlur: number
} {
  if (!text.trim()) throw new Error('The watermark text is required.')
  const longestEdge = Math.max(width, height)
  const initialFontSize = Math.max(config.minimumFontPixels, Math.round(longestEdge * config.baseFontSizeRatio))
  const margin = Math.max(1, Math.round(longestEdge * config.marginRatio))
  const shadowOffset = config.shadow.enabled ? Math.max(1, Math.round(longestEdge * 0.0025)) : 0
  const shadowBlur = config.shadow.enabled ? Math.max(0, Math.round(longestEdge * config.shadow.blurRatio)) : 0

  for (let fontSize = initialFontSize; fontSize >= config.minimumFontPixels; fontSize--) {
    const edgeSafetyPadding = Math.max(
      4,
      Math.ceil(fontSize * 0.35),
      shadowBlur + shadowOffset,
    )
    // edgeSafetyPadding already contains the complete shadow allowance, so the
    // shadow extent must not be subtracted from the safe dimensions a second time.
    const safeWidth = width - (2 * (margin + edgeSafetyPadding))
    const safeHeight = height - (2 * (margin + edgeSafetyPadding))
    const maximumTextWidth = Math.min(Math.floor(width * config.maximumWidthRatio), safeWidth)
    if (maximumTextWidth <= 0 || safeHeight <= 0) continue
    const lineAdvance = Math.ceil(Math.max(
      fontSize * 1.35,
      fontSize + shadowBlur + shadowOffset,
    ))
    const firstLineHeight = Math.ceil(fontSize * 1.25)
    const heightLineCapacity = safeHeight < firstLineHeight
      ? 0
      : 1 + Math.floor((safeHeight - firstLineHeight) / lineAdvance)
    const lineCapacity = Math.min(MAX_WATERMARK_LINES, heightLineCapacity)
    if (lineCapacity < 1) continue
    const lines = layoutWatermarkLines(text, maximumTextWidth, fontSize, lineCapacity)
    if (!lines) continue
    const estimatedBlockHeight = Math.ceil(fontSize * 1.25) + ((lines.length - 1) * lineAdvance)
    if (estimatedBlockHeight > safeHeight) continue
    return {
      lines,
      fontSize,
      margin,
      edgeSafetyPadding,
      lineAdvance,
      shadowOffset,
      shadowBlur,
    }
  }

  throw new Error('The watermark cannot be laid out safely within the bounded overlay capacity.')
}

function layoutWatermarkLines(
  text: string,
  maximumWidth: number,
  fontSize: number,
  maximumLines: number,
): string[] | null {
  const separatorIndex = text.lastIndexOf(' | ')
  if (separatorIndex < 0) {
    if (!text.trim()) return null
    if (estimatedTextWidth(text, fontSize) <= maximumWidth) return [text]
    return wrapSignature(text, maximumWidth, fontSize, maximumLines)
  }

  const signature = text.slice(0, separatorIndex).trimEnd()
  const domain = text.slice(separatorIndex + 3).trimStart()
  const photographerCredit = signature.replace(/^©\s*/u, '').trim()
  if (!photographerCredit || !domain || estimatedTextWidth(domain, fontSize) > maximumWidth) return null
  if (estimatedTextWidth(text, fontSize) <= maximumWidth) return [text]
  if (maximumLines < 2) return null
  if (estimatedTextWidth(signature, fontSize) <= maximumWidth) return [signature, domain]

  const signatureLines = wrapSignature(signature, maximumWidth, fontSize, maximumLines - 1)
  return signatureLines ? [...signatureLines, domain] : null
}

function wrapSignature(text: string, maximumWidth: number, fontSize: number, maximumLines: number): string[] | null {
  const tokens = tokenizeForWrapping(text)
  const lines: string[] = []
  let line = ''

  for (const token of tokens) {
    const parts = splitOversizedToken(token, maximumWidth, fontSize)
    if (!parts) return null
    for (const part of parts) {
      const candidate = `${line}${part}`
      if (estimatedTextWidth(candidate, fontSize) <= maximumWidth) {
        line = candidate
        continue
      }
      if (!line) return null
      lines.push(line)
      if (lines.length >= maximumLines) return null
      line = part
    }
  }
  if (line) lines.push(line)
  return lines.length > 0 && lines.length <= maximumLines ? lines : null
}

function splitOversizedToken(token: string, maximumWidth: number, fontSize: number): string[] | null {
  if (estimatedTextWidth(token, fontSize) <= maximumWidth) return [token]
  const graphemes = Array.from(
    new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(token),
    ({ segment }) => segment,
  )
  const parts: string[] = []
  let part = ''
  for (const grapheme of graphemes) {
    if (estimatedTextWidth(grapheme, fontSize) > maximumWidth) return null
    const candidate = `${part}${grapheme}`
    if (estimatedTextWidth(candidate, fontSize) <= maximumWidth) {
      part = candidate
      continue
    }
    if (!part) return null
    parts.push(part)
    part = grapheme
  }
  if (part) parts.push(part)
  return parts.length > 0 ? parts : null
}

function tokenizeForWrapping(text: string): string[] {
  const graphemes = Array.from(new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(text), ({ segment }) => segment)
  const tokens: string[] = []
  let latinToken = ''
  const flushLatin = () => {
    if (latinToken) tokens.push(latinToken)
    latinToken = ''
  }
  for (const grapheme of graphemes) {
    if (/^[\u0000-\u007f]+$/u.test(grapheme) && !/^\s+$/u.test(grapheme)) {
      latinToken += grapheme
    } else {
      flushLatin()
      tokens.push(grapheme)
    }
  }
  flushLatin()
  return tokens
}

function estimatedTextWidth(text: string, fontSize: number): number {
  // Cloudflare Images exposes no text-measurement API. These deliberately conservative
  // Noto Sans CJK-oriented weights are only a layout guard; a real Images smoke test is
  // still required to confirm pixel bounds, line height, and glyph rendering.
  let weight = 0
  for (const { segment } of new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(text)) {
    if (/^\s+$/u.test(segment)) weight += 0.4
    else if (/^[\u0000-\u007f]+$/u.test(segment)) weight += 0.72
    else if (/^[\u0000-\u00ff]+$/u.test(segment)) weight += 0.9
    else weight += 1.08
  }
  return weight * fontSize
}
