import { readGalleryRequestBody } from './galleryBodyReader.ts'

export const GALLERY_JSON_BODY_LIMIT_BYTES = 8 * 1024

export type GalleryJsonParseErrorCode =
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'INVALID_JSON'
  | 'INVALID_JSON_TOP_LEVEL'

export class GalleryJsonParseError extends Error {
  readonly code: GalleryJsonParseErrorCode

  constructor(code: GalleryJsonParseErrorCode) {
    super('Gallery JSON request validation failed.')
    this.name = 'GalleryJsonParseError'
    this.code = code
  }
}

export async function parseGalleryJsonObject(
  request: Request,
  maximumBytes: number,
): Promise<Record<string, unknown>> {
  if (!isJsonContentType(request.headers.get('content-type'))) {
    throw new GalleryJsonParseError('UNSUPPORTED_MEDIA_TYPE')
  }

  const bytes = await readGalleryRequestBody(request, maximumBytes)
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)
  } catch {
    throw new GalleryJsonParseError('INVALID_JSON')
  }

  let value: unknown
  try {
    value = parseStrictJson(text)
  } catch {
    throw new GalleryJsonParseError('INVALID_JSON')
  }
  if (!isPlainRecord(value)) {
    throw new GalleryJsonParseError('INVALID_JSON_TOP_LEVEL')
  }
  return value
}

function isJsonContentType(value: string | null): boolean {
  if (value === null) return false
  return /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/iu.test(value.trim())
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype
}

// JSON.parse accepts duplicate object names and silently keeps only the last value.
// This bounded recursive-descent parser rejects duplicates at every nesting level.
function parseStrictJson(text: string): unknown {
  let offset = 0
  let nodes = 0
  const maximumDepth = 32
  const maximumNodes = 2_048

  const skipWhitespace = (): void => {
    while (offset < text.length
      && (text[offset] === ' ' || text[offset] === '\t' || text[offset] === '\r' || text[offset] === '\n')) {
      offset += 1
    }
  }

  const parseValue = (depth: number): unknown => {
    if (depth > maximumDepth || ++nodes > maximumNodes) throw new Error('JSON structure limit exceeded.')
    skipWhitespace()
    const token = text[offset]
    if (token === '{') return parseObject(depth + 1)
    if (token === '[') return parseArray(depth + 1)
    if (token === '"') return parseString()
    for (const [literal, result] of [['true', true], ['false', false], ['null', null]] as const) {
      if (text.startsWith(literal, offset)) {
        offset += literal.length
        return result
      }
    }
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(text.slice(offset))
    if (!number) throw new Error('Invalid JSON value.')
    offset += number[0].length
    const result = Number(number[0])
    if (!Number.isFinite(result)) throw new Error('Invalid JSON number.')
    return result
  }

  const parseString = (): string => {
    const start = offset
    offset += 1
    while (offset < text.length) {
      const code = text.charCodeAt(offset)
      if (code === 0x22) {
        offset += 1
        return JSON.parse(text.slice(start, offset)) as string
      }
      if (code < 0x20) throw new Error('Invalid JSON string.')
      if (code === 0x5c) {
        offset += 1
        if (offset >= text.length || !/["\\/bfnrtu]/u.test(text[offset] as string)) {
          throw new Error('Invalid JSON escape.')
        }
        if (text[offset] === 'u') {
          if (!/^[0-9a-fA-F]{4}$/u.test(text.slice(offset + 1, offset + 5))) {
            throw new Error('Invalid Unicode escape.')
          }
          offset += 4
        }
      }
      offset += 1
    }
    throw new Error('Unterminated JSON string.')
  }

  const parseObject = (depth: number): Record<string, unknown> => {
    offset += 1
    skipWhitespace()
    const result: Record<string, unknown> = {}
    const keys = new Set<string>()
    if (text[offset] === '}') { offset += 1; return result }
    while (true) {
      skipWhitespace()
      if (text[offset] !== '"') throw new Error('Invalid JSON object key.')
      const key = parseString()
      if (keys.has(key)) throw new Error('Duplicate JSON object key.')
      keys.add(key)
      skipWhitespace()
      if (text[offset] !== ':') throw new Error('Invalid JSON object.')
      offset += 1
      Object.defineProperty(result, key, {
        value: parseValue(depth), enumerable: true, configurable: true, writable: true,
      })
      skipWhitespace()
      if (text[offset] === '}') { offset += 1; return result }
      if (text[offset] !== ',') throw new Error('Invalid JSON object.')
      offset += 1
    }
  }

  const parseArray = (depth: number): unknown[] => {
    offset += 1
    skipWhitespace()
    const result: unknown[] = []
    if (text[offset] === ']') { offset += 1; return result }
    while (true) {
      result.push(parseValue(depth))
      skipWhitespace()
      if (text[offset] === ']') { offset += 1; return result }
      if (text[offset] !== ',') throw new Error('Invalid JSON array.')
      offset += 1
    }
  }

  const result = parseValue(0)
  skipWhitespace()
  if (offset !== text.length) throw new Error('Unexpected trailing JSON data.')
  return result
}
