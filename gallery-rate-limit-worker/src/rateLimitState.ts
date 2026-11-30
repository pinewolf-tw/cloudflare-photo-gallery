import {
  GALLERY_RATE_LIMIT_PROTOCOL_VERSION,
  parseGalleryRateLimitRequest,
  type GalleryRateLimitAction,
  type GalleryRateLimitRequest,
  type GalleryRateLimitResponse,
} from './protocol.ts'

export const GALLERY_RATE_LIMIT_LEDGER_RETENTION_SECONDS = 7_200

export interface GalleryRateLimitPolicy {
  readonly version: string
  readonly shortWindowSeconds: number
  readonly shortQuota: number
  readonly longWindowSeconds: number
  readonly longQuota: number
}

export interface GalleryRateLimitStatementResult {
  readonly changes: number
}

export interface GalleryRateLimitSqlExecutor {
  run(sql: string, ...bindings: readonly unknown[]): GalleryRateLimitStatementResult
  get(sql: string, ...bindings: readonly unknown[]): Record<string, unknown> | undefined
}

// The future DO adapter must implement this with ctx.storage.transactionSync().
// The callback is deliberately synchronous: no Promise can cross this boundary.
export interface GalleryRateLimitTransactionalStorage {
  transactionSync<T>(callback: (sql: GalleryRateLimitSqlExecutor) => T): T
}

export const GALLERY_RATE_LIMIT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS rate_limit_state (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  action TEXT NOT NULL CHECK (action IN ('create-draft','upload-attempt','finalize-attempt')),
  policy_version TEXT NOT NULL CHECK (length(policy_version) BETWEEN 1 AND 64),
  short_window_seconds INTEGER NOT NULL CHECK (short_window_seconds > 0),
  short_bucket_start INTEGER NOT NULL CHECK (short_bucket_start >= 0),
  short_counter INTEGER NOT NULL CHECK (short_counter >= 0),
  long_window_seconds INTEGER NOT NULL CHECK (long_window_seconds > short_window_seconds),
  long_bucket_start INTEGER NOT NULL CHECK (long_bucket_start >= 0),
  long_counter INTEGER NOT NULL CHECK (long_counter >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
);
CREATE TABLE IF NOT EXISTS rate_limit_reservations (
  reservation_id TEXT PRIMARY KEY CHECK (
    length(reservation_id) BETWEEN 16 AND 128
    AND reservation_id NOT GLOB '*[^A-Za-z0-9_.:-]*'
  ),
  request_signature TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('GRANTED','RATE_LIMITED')),
  retry_after_seconds INTEGER,
  blocked_short INTEGER NOT NULL CHECK (blocked_short IN (0,1)),
  blocked_long INTEGER NOT NULL CHECK (blocked_long IN (0,1)),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_reservations_expires
  ON rate_limit_reservations (expires_at);
`

const READ_LEDGER_SQL = `SELECT * FROM rate_limit_reservations WHERE reservation_id = ?`
const READ_STATE_SQL = `SELECT * FROM rate_limit_state WHERE singleton_id = 1`
const CLEAN_LEDGER_SQL = `DELETE FROM rate_limit_reservations WHERE expires_at <= ?`

export function reserveGalleryRateLimit(
  storage: GalleryRateLimitTransactionalStorage,
  rawRequest: unknown,
  objectAction: GalleryRateLimitAction,
  policy: Readonly<GalleryRateLimitPolicy>,
  nowEpochSeconds: number,
): GalleryRateLimitResponse {
  let request: GalleryRateLimitRequest
  try {
    request = parseGalleryRateLimitRequest(rawRequest)
    if (request.action !== objectAction) throw new TypeError('Object action mismatch.')
    assertPolicy(policy)
    assertEpoch(nowEpochSeconds)
  } catch {
    return unavailable()
  }

  try {
    return storage.transactionSync((sql) => {
      sql.run(CLEAN_LEDGER_SQL, nowEpochSeconds)
      const signature = `${request.protocolVersion}:${request.action}`
      const prior = sql.get(READ_LEDGER_SQL, request.reservationId)
      if (prior) return replayLedger(prior, request, signature)

      const shortStart = bucketStart(nowEpochSeconds, policy.shortWindowSeconds)
      const longStart = bucketStart(nowEpochSeconds, policy.longWindowSeconds)
      const current = sql.get(READ_STATE_SQL)
      const state = normalizeState(current, request.action, policy, shortStart, longStart)
      const blockedShort = state.shortCounter >= policy.shortQuota
      const blockedLong = state.longCounter >= policy.longQuota

      if (blockedShort || blockedLong) {
        const retryAfterSeconds = Math.max(
          blockedShort ? shortStart + policy.shortWindowSeconds - nowEpochSeconds : 1,
          blockedLong ? longStart + policy.longWindowSeconds - nowEpochSeconds : 1,
          1,
        )
        // Denials are deliberately not persisted. Persisting one row for every
        // attacker-controlled reservation ID would turn the limiter itself into
        // an unbounded storage-amplification vector. Existing RATE_LIMITED rows
        // from the earlier format remain readable through replayLedger().
        return {
          protocolVersion: GALLERY_RATE_LIMIT_PROTOCOL_VERSION,
          status: 'RATE_LIMITED',
          reservationId: request.reservationId,
          retryAfterSeconds,
          blockedWindows: blockedWindows(blockedShort, blockedLong),
        }
      }

      sql.run(`INSERT INTO rate_limit_state (
          singleton_id, action, policy_version,
          short_window_seconds, short_bucket_start, short_counter,
          long_window_seconds, long_bucket_start, long_counter, updated_at
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(singleton_id) DO UPDATE SET
          action=excluded.action, policy_version=excluded.policy_version,
          short_window_seconds=excluded.short_window_seconds,
          short_bucket_start=excluded.short_bucket_start,
          short_counter=excluded.short_counter,
          long_window_seconds=excluded.long_window_seconds,
          long_bucket_start=excluded.long_bucket_start,
          long_counter=excluded.long_counter, updated_at=excluded.updated_at`,
      request.action, policy.version,
      policy.shortWindowSeconds, shortStart, state.shortCounter + 1,
      policy.longWindowSeconds, longStart, state.longCounter + 1, nowEpochSeconds)
      insertLedger(sql, request, signature, policy.version, 'GRANTED', null,
        false, false, nowEpochSeconds)
      return {
        protocolVersion: GALLERY_RATE_LIMIT_PROTOCOL_VERSION,
        status: 'GRANTED',
        reservationId: request.reservationId,
      }
    })
  } catch {
    return unavailable()
  }
}

export function cleanupExpiredGalleryRateLimitLedger(
  storage: GalleryRateLimitTransactionalStorage,
  nowEpochSeconds: number,
): number {
  try {
    assertEpoch(nowEpochSeconds)
    return storage.transactionSync((sql) => sql.run(CLEAN_LEDGER_SQL, nowEpochSeconds).changes)
  } catch {
    throw new Error('Gallery rate limit storage unavailable.')
  }
}

function normalizeState(
  row: Record<string, unknown> | undefined,
  action: GalleryRateLimitAction,
  policy: Readonly<GalleryRateLimitPolicy>,
  shortStart: number,
  longStart: number,
) {
  if (!row) return { shortCounter: 0, longCounter: 0 }
  if (row.action !== action) throw new Error('Object action mismatch.')
  const shortCounter = row.short_window_seconds === policy.shortWindowSeconds
    && row.short_bucket_start === shortStart ? integer(row.short_counter) : 0
  const longCounter = row.long_window_seconds === policy.longWindowSeconds
    && row.long_bucket_start === longStart ? integer(row.long_counter) : 0
  return { shortCounter, longCounter }
}

function replayLedger(
  row: Record<string, unknown>,
  request: GalleryRateLimitRequest,
  signature: string,
): GalleryRateLimitResponse {
  if (row.request_signature !== signature) throw new Error('Reservation request mismatch.')
  if (row.decision === 'GRANTED') {
    return { protocolVersion: GALLERY_RATE_LIMIT_PROTOCOL_VERSION, status: 'GRANTED', reservationId: request.reservationId }
  }
  if (row.decision !== 'RATE_LIMITED') throw new Error('Invalid reservation decision.')
  const retryAfterSeconds = integer(row.retry_after_seconds)
  return {
    protocolVersion: GALLERY_RATE_LIMIT_PROTOCOL_VERSION,
    status: 'RATE_LIMITED',
    reservationId: request.reservationId,
    retryAfterSeconds: Math.max(1, retryAfterSeconds),
    blockedWindows: blockedWindows(row.blocked_short === 1, row.blocked_long === 1),
  }
}

function insertLedger(
  sql: GalleryRateLimitSqlExecutor,
  request: GalleryRateLimitRequest,
  signature: string,
  policyVersion: string,
  decision: 'GRANTED' | 'RATE_LIMITED',
  retryAfterSeconds: number | null,
  blockedShort: boolean,
  blockedLong: boolean,
  now: number,
) {
  sql.run(`INSERT INTO rate_limit_reservations (
      reservation_id, request_signature, policy_version, decision,
      retry_after_seconds, blocked_short, blocked_long, created_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  request.reservationId, signature, policyVersion, decision, retryAfterSeconds,
  blockedShort ? 1 : 0, blockedLong ? 1 : 0, now,
  now + GALLERY_RATE_LIMIT_LEDGER_RETENTION_SECONDS)
}

function blockedWindows(short: boolean, long: boolean): readonly ('short' | 'long')[] {
  const result: ('short' | 'long')[] = []
  if (short) result.push('short')
  if (long) result.push('long')
  if (result.length === 0) throw new Error('Missing blocked window.')
  return result
}

function bucketStart(now: number, windowSeconds: number) {
  return Math.floor(now / windowSeconds) * windowSeconds
}

function integer(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error('Invalid stored state.')
  return value as number
}

function assertEpoch(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('Invalid rate limit time.')
}

function assertPolicy(policy: Readonly<GalleryRateLimitPolicy>) {
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(policy.version)
    || !Number.isSafeInteger(policy.shortWindowSeconds) || policy.shortWindowSeconds <= 0
    || !Number.isSafeInteger(policy.longWindowSeconds) || policy.longWindowSeconds <= policy.shortWindowSeconds
    || !Number.isSafeInteger(policy.shortQuota) || policy.shortQuota <= 0
    || !Number.isSafeInteger(policy.longQuota) || policy.longQuota <= 0) {
    throw new TypeError('Invalid Gallery rate limit policy.')
  }
}

function unavailable(): GalleryRateLimitResponse {
  return {
    protocolVersion: GALLERY_RATE_LIMIT_PROTOCOL_VERSION,
    status: 'DB_FAILURE',
    code: 'RATE_LIMIT_UNAVAILABLE',
  }
}
