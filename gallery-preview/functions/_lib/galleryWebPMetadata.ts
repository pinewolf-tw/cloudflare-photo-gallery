// RFC 9649, extended WebP header: ICC (0x20), EXIF (0x08), XMP (0x04).
const METADATA_FLAGS = 0x2c
const METADATA_CHUNKS = ['ICCP', 'EXIF', 'XMP '] as const

function scanWebP(input: ArrayBuffer) {
  const bytes = new Uint8Array(input)
  const view = new DataView(input)
  if (bytes.length < 20 || fourCC(bytes, 0) !== 'RIFF' || fourCC(bytes, 8) !== 'WEBP'
    || view.getUint32(4, true) !== bytes.length - 8) {
    throw new TypeError('Invalid WebP container.')
  }

  const retained: { start: number; end: number }[] = []
  const metadataChunks = new Set<string>()
  let flags: number | null = null
  let outputSize = 12
  let entries = 0
  for (let start = 12; start < bytes.length;) {
    if (start + 8 > bytes.length || ++entries > 4_096) throw new TypeError('Invalid WebP chunk header.')
    const type = fourCC(bytes, start)
    const size = view.getUint32(start + 4, true)
    const end = start + 8 + size + size % 2
    if (end > bytes.length || (size % 2 !== 0 && bytes[end - 1] !== 0)) {
      throw new TypeError('Invalid WebP chunk size or padding.')
    }
    if (type === 'VP8X') {
      if (start !== 12 || size !== 10) throw new TypeError('Invalid WebP extended header.')
      flags = bytes[start + 8] as number
    }
    if (METADATA_CHUNKS.some((chunk) => chunk === type)) {
      metadataChunks.add(type.trimEnd())
    } else {
      retained.push({ start, end })
      outputSize += end - start
    }
    start = end
  }

  return { bytes, flags, metadataChunks, retained, outputSize }
}

export function stripGalleryWebPMetadata(input: ArrayBuffer): ArrayBuffer {
  const { bytes, flags, metadataChunks, retained, outputSize } = scanWebP(input)
  if (metadataChunks.size === 0 && (flags === null || (flags & METADATA_FLAGS) === 0)) return input

  const output = new ArrayBuffer(outputSize)
  const sanitized = new Uint8Array(output)
  sanitized.set(bytes.subarray(0, 12))
  let destination = 12
  for (const { start, end } of retained) {
    sanitized.set(bytes.subarray(start, end), destination)
    destination += end - start
  }
  new DataView(output).setUint32(4, outputSize - 8, true)
  if (flags !== null) sanitized[20] = flags & ~METADATA_FLAGS
  return output
}

function fourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4))
}
