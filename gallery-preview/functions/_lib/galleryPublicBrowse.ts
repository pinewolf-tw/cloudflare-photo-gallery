import { galleryConfig } from '../../../src/gallery/config.ts'
import { canonicalLocation, normalizeLocation, type GalleryBrowseQuery } from '../../../src/gallery/publicBrowse.ts'

const ID = /^photo_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const DATE = /^\d{4}-\d{2}-\d{2}$/u
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u
const SPACE = ' \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
// Cloudflare D1 rejects long GLOB patterns. Check UUID structure with position
// predicates and use a short GLOB only to reject non-hex characters.
const PUBLIC_PHOTO_ID = `length(id) = 42 AND substr(id, 1, 6) = 'photo_'
    AND substr(id, 15, 1) = '-' AND substr(id, 20, 1) = '-'
    AND substr(id, 21, 1) = '4' AND substr(id, 25, 1) = '-'
    AND substr(id, 26, 1) IN ('8', '9', 'a', 'b') AND substr(id, 30, 1) = '-'
    AND length(replace(substr(id, 7), '-', '')) = 32
    AND replace(substr(id, 7), '-', '') NOT GLOB '*[^0-9a-f]*'
    AND instr(id, char(0)) = 0`

function safeText(column: string, max?: number): string {
  return `length(${column}) BETWEEN 1 AND ${max ?? 'length(' + column + ')'}
    AND ${column} = trim(${column}, '${SPACE}')
    AND instr(${column}, char(0)) = 0
    AND ${column} NOT GLOB ('*[' || char(1) || '-' || char(31) || char(127) || ']*')`
}

const LOCATION_SQL = "lower(trim(replace(stadium, char(12288), ' '), '" + SPACE + "'))"
const sqlText = (value: string) => "'" + value.replaceAll("'", "''") + "'"
const LOCATION_ALIASES = galleryConfig.locations.flatMap(({name, aliases}) => [name, ...aliases].map(
  (alias) => 'WHEN ' + sqlText(normalizeLocation(alias)) + ' THEN ' + sqlText(normalizeLocation(name)),
)).join(' ')
const LOCATION_EXPRESSION = LOCATION_ALIASES
  ? 'CASE ' + LOCATION_SQL + ' ' + LOCATION_ALIASES + ' ELSE ' + LOCATION_SQL + ' END'
  : LOCATION_SQL

// Keep the shared dataset aligned with isSimpleV1GalleryPhotoPublic and the public DTO.
const PUBLIC_PHOTOS = `WITH eligible AS (
  SELECT id AS photoId, taken_date AS takenDate, photographer_name AS photographerName,
    stadium,
    NULLIF(${LOCATION_EXPRESSION}, '') AS location,
    description, published_at AS publishedAt, active_version AS activeVersion
  FROM gallery_photos
  WHERE status = 'approved'
    AND typeof(active_version) = 'integer' AND active_version BETWEEN 1 AND 9007199254740991
    AND ${safeText('active_display_object_key')} AND ${safeText('active_thumbnail_object_key')}
    AND published_at = strftime('%Y-%m-%dT%H:%M:%fZ', published_at, '+0 days')
    AND taken_date = date(taken_date, '+0 days')
    AND ${PUBLIC_PHOTO_ID} AND ${safeText('photographer_name', 100)}
    AND (stadium IS NULL OR (${safeText('stadium', 120)}))
    AND (description IS NULL OR (${safeText('description', 1000)}))
)`

function validDate(value: string): boolean {
  return DATE.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 10) === value
}

function validLocation(value: unknown): value is string | null {
  if (value === null) return true
  if (typeof value !== 'string' || value.length === 0 || value.length > 120 || value.trim() !== value) return false
  // Control characters are rejected at the public query boundary.
  // oxlint-disable-next-line no-control-regex
  return !/[\u0000-\u001f\u007f]/u.test(value)
}

export function parseGalleryBrowse(params: URLSearchParams) {
  const view = params.get('view')
  if (view !== 'photos' && view !== 'albums' && view !== 'locations') return null
  const keys = view === 'photos' ? ['view', 'limit', 'cursor', 'takenDate', 'stadium'] : ['view', 'limit', 'cursor']
  for (const key of params.keys()) {
    if (!keys.includes(key) || params.getAll(key).length !== 1) return null
  }
  const rawLimit = params.get('limit') ?? '20'
  if (!/^[1-9]\d?$/u.test(rawLimit) || Number(rawLimit) > 50) return null
  const takenDate = params.get('takenDate')
  const location = params.get('stadium')
  const stadium = location === '' ? null : location
  if ((takenDate !== null && !validDate(takenDate)) || !validLocation(stadium)) return null
  const query: GalleryBrowseQuery = view === 'photos'
    ? { view, ...(takenDate === null ? {} : { takenDate }), ...(params.has('stadium') ? { stadium: typeof stadium === 'string' ? canonicalLocation(stadium) : stadium } : {}) }
    : { view }
  const scope = JSON.stringify(query)
  const raw = params.get('cursor')
  let cursor: (string | null)[] | null = null
  if (raw !== null) {
    if (raw.length > 1600) return null
    try {
      const data: unknown = JSON.parse(raw)
      if (!Array.isArray(data) || data[0] !== scope) return null
      const [, first, second] = data
      if (view === 'photos') {
        if (data.length !== 3 || typeof first !== 'string' || !TIMESTAMP.test(first)
          || !Number.isFinite(Date.parse(first)) || new Date(first).toISOString() !== first
          || typeof second !== 'string' || !ID.test(second)) return null
      } else if (view === 'albums') {
        if (data.length !== 3 || typeof first !== 'string' || !validDate(first) || !validLocation(second)) return null
      } else if (data.length !== 2 || !validLocation(first)) return null
      cursor = data.slice(1)
    } catch {
      return null
    }
  }
  return { query, scope, cursor, limit: Number(rawLimit) }
}

type BrowseRequest = NonNullable<ReturnType<typeof parseGalleryBrowse>>

export async function readGalleryBrowse(database: D1Database, { query, scope, cursor, limit }: BrowseRequest) {
  const args: (string | number | null)[] = []
  let sql: string
  let members: 'photos' | 'albums' | 'locations'
  let cursorFields: string[]
  if (query.view === 'photos') {
    members = 'photos'
    cursorFields = ['publishedAt', 'photoId']
    const conditions: string[] = []
    if (query.takenDate !== undefined) {
      conditions.push('takenDate = ?')
      args.push(query.takenDate)
    }
    if (query.stadium !== undefined) {
      conditions.push('location IS ?')
      args.push(query.stadium)
    }
    if (cursor) {
      conditions.push('(publishedAt, photoId) < (?, ?)')
      args.push(...cursor)
    }
    sql = `SELECT photoId, takenDate, photographerName, stadium, description, publishedAt, activeVersion
      FROM eligible ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''}
      ORDER BY publishedAt DESC, photoId DESC`
  } else if (query.view === 'albums') {
    members = 'albums'
    cursorFields = ['takenDate', 'stadium']
    if (cursor) args.push(cursor[0], cursor[0], cursor[1])
    sql = `, ranked AS (
        SELECT takenDate, location AS stadium, photoId, activeVersion,
          count(*) OVER (PARTITION BY takenDate, location) AS count,
          row_number() OVER (PARTITION BY takenDate, location ORDER BY publishedAt DESC, photoId DESC) AS rank
        FROM eligible
        ${cursor ? "WHERE takenDate < ? OR (takenDate = ? AND coalesce(location, '') > coalesce(?, ''))" : ''}
      )
      SELECT takenDate, stadium, count, photoId AS coverPhotoId, activeVersion AS coverVersion
      FROM ranked WHERE rank = 1 ORDER BY takenDate DESC, coalesce(stadium, '')`
  } else {
    members = 'locations'
    cursorFields = ['stadium']
    if (cursor) args.push(cursor[0])
    sql = `SELECT DISTINCT location AS stadium FROM eligible
      ${cursor ? "WHERE coalesce(location, '') > coalesce(?, '')" : ''}
      ORDER BY coalesce(location, '')`
  }
  const { results } = await database.prepare(`${PUBLIC_PHOTOS} ${sql} LIMIT ?`).bind(...args, limit + 1).all<Record<string, unknown>>()
  const rows = results.slice(0, limit)
  const last = rows.at(-1)
  return {
    [members]: rows,
    nextCursor: results.length > limit && last
      ? JSON.stringify([scope, ...cursorFields.map((field) => last[field])])
      : null,
  }
}
