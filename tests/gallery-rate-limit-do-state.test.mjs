import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'

import {
  GALLERY_RATE_LIMIT_LEDGER_RETENTION_SECONDS,
  GALLERY_RATE_LIMIT_SCHEMA_SQL,
  cleanupExpiredGalleryRateLimitLedger,
  reserveGalleryRateLimit,
} from '../gallery-rate-limit-worker/src/rateLimitState.ts'
import { parseGalleryRateLimitRequest } from '../gallery-rate-limit-worker/src/protocol.ts'

const POLICY = Object.freeze({
  version: 'preview-v1', shortWindowSeconds: 60, shortQuota: 2,
  longWindowSeconds: 3600, longQuota: 4,
})
let sequence = 0

test('first reservation is GRANTED and persists both counters without sensitive data', () => {
  using db = database()
  const result = reserve(db, request(), POLICY, 1)
  assert.equal(result.status, 'GRANTED')
  assert.deepEqual(state(db), { short_counter: 1, long_counter: 1 })
  const serialized = JSON.stringify([...db.prepare('SELECT * FROM rate_limit_state').all(), ...db.prepare('SELECT * FROM rate_limit_reservations').all()])
  assert.doesNotMatch(serialized, /127\.0\.0\.1|upload-token|photographer|photo/i)
})

test('retrying the same reservation returns its decision without another debit', () => {
  using db = database()
  const value = request()
  assert.equal(reserve(db, value, POLICY, 1).status, 'GRANTED')
  assert.equal(reserve(db, value, POLICY, 2).status, 'GRANTED')
  assert.deepEqual(state(db), { short_counter: 1, long_counter: 1 })
})

test('same reservation ID with a conflicting stored request signature reaches ledger conflict and fails closed', () => {
  using db = database()
  const value = request('create-draft')
  reserve(db, value, POLICY, 1)
  db.prepare('UPDATE rate_limit_reservations SET request_signature = ? WHERE reservation_id = ?')
    .run('1:upload-attempt', value.reservationId)
  assert.equal(reserve(db, value, POLICY, 2).status, 'DB_FAILURE')
  assert.deepEqual(state(db), { short_counter: 1, long_counter: 1 })
})

test('short quota denial changes neither counter and reports Retry-After', () => {
  using db = database()
  reserve(db, request(), { ...POLICY, shortQuota: 1 }, 1)
  const result = reserve(db, request(), { ...POLICY, shortQuota: 1 }, 2)
  assert.deepEqual(result.blockedWindows, ['short'])
  assert.equal(result.retryAfterSeconds, 58)
  assert.deepEqual(state(db), { short_counter: 1, long_counter: 1 })
  assert.equal(ledgerCount(db), 1)
})

test('many RATE_LIMITED requests add no ledger rows and never change either counter', () => {
  using db = database()
  const policy = { ...POLICY, shortQuota: 1, longQuota: 1 }
  reserve(db, request(), policy, 1)
  const before = state(db)
  for (let index = 0; index < 100; index += 1) {
    assert.equal(reserve(db, request(), policy, 2).status, 'RATE_LIMITED')
  }
  assert.deepEqual(state(db), before)
  assert.equal(ledgerCount(db), 1)
})

test('a denied reservation ID is re-evaluated and may be granted after rollover', () => {
  using db = database()
  const policy = { ...POLICY, shortQuota: 1, longQuota: 10 }
  reserve(db, request(), policy, 1)
  const retried = request()
  assert.equal(reserve(db, retried, policy, 2).status, 'RATE_LIMITED')
  assert.equal(ledgerRow(db, retried.reservationId), undefined)
  assert.equal(reserve(db, retried, policy, 60).status, 'GRANTED')
  assert.equal(ledgerRow(db, retried.reservationId).decision, 'GRANTED')
  assert.deepEqual(state(db), { short_counter: 1, long_counter: 2 })
})

test('legacy RATE_LIMITED ledger rows remain replayable without changing counters', () => {
  using db = database()
  const value = request()
  db.prepare(`INSERT INTO rate_limit_reservations (
    reservation_id, request_signature, policy_version, decision,
    retry_after_seconds, blocked_short, blocked_long, created_at, expires_at
  ) VALUES (?, ?, ?, 'RATE_LIMITED', 42, 1, 0, 1, 7201)`).run(
    value.reservationId, '1:create-draft', POLICY.version,
  )
  const result = reserve(db, value, POLICY, 2)
  assert.equal(result.status, 'RATE_LIMITED')
  assert.equal(result.retryAfterSeconds, 42)
  assert.deepEqual(result.blockedWindows, ['short'])
  assert.equal(state(db), undefined)
  assert.equal(ledgerCount(db), 1)
})

test('all three actions execute the complete state and granted-ledger flow', () => {
  for (const action of ['create-draft', 'upload-attempt', 'finalize-attempt']) {
    using db = database()
    const value = request(action)
    assert.equal(reserve(db, value, POLICY, 1, action).status, 'GRANTED')
    assert.equal(db.prepare('SELECT action FROM rate_limit_state').get().action, action)
    assert.equal(ledgerRow(db, value.reservationId).decision, 'GRANTED')
    assert.equal(reserve(db, value, POLICY, 2, action).status, 'GRANTED')
    assert.deepEqual(state(db), { short_counter: 1, long_counter: 1 })
  }
})

test('long quota denial after short rollover changes neither counter', () => {
  using db = database()
  const policy = { ...POLICY, shortQuota: 10, longQuota: 1 }
  reserve(db, request(), policy, 1)
  const result = reserve(db, request(), policy, 61)
  assert.equal(result.status, 'RATE_LIMITED')
  assert.deepEqual(result.blockedWindows, ['long'])
  assert.equal(result.retryAfterSeconds, 3539)
  assert.deepEqual(state(db), { short_counter: 1, long_counter: 1 })
})

test('short and long windows roll over independently', () => {
  using db = database()
  reserve(db, request(), POLICY, 59)
  reserve(db, request(), POLICY, 60)
  assert.deepEqual(state(db), { short_counter: 1, long_counter: 2 })
  reserve(db, request(), POLICY, 3600)
  assert.deepEqual(state(db), { short_counter: 1, long_counter: 1 })
})

test('UTC midnight is handled as an epoch bucket boundary', () => {
  using db = database()
  const midnight = Date.parse('2026-10-23T00:00:00Z') / 1000
  reserve(db, request(), POLICY, midnight - 1)
  reserve(db, request(), POLICY, midnight)
  const row = db.prepare('SELECT short_bucket_start, long_bucket_start FROM rate_limit_state').get()
  assert.equal(row.short_bucket_start, midnight)
  assert.equal(row.long_bucket_start, midnight)
})

test('policy changes reset changed windows but old reservation retries retain their old decision', () => {
  using db = database()
  const original = request()
  reserve(db, original, POLICY, 10)
  const changed = { ...POLICY, version: 'preview-v2', shortWindowSeconds: 30, shortQuota: 1 }
  reserve(db, request(), changed, 10)
  assert.deepEqual(state(db), { short_counter: 1, long_counter: 2 })
  assert.equal(reserve(db, original, { ...changed, shortQuota: 99 }, 11).status, 'GRANTED')
  assert.deepEqual(state(db), { short_counter: 1, long_counter: 2 })
})

test('expired ledger entries may be cleaned without changing active counters', () => {
  using db = database()
  reserve(db, request(), POLICY, 1)
  const before = state(db)
  assert.equal(cleanupExpiredGalleryRateLimitLedger(db, GALLERY_RATE_LIMIT_LEDGER_RETENTION_SECONDS), 0)
  assert.equal(cleanupExpiredGalleryRateLimitLedger(db, GALLERY_RATE_LIMIT_LEDGER_RETENTION_SECONDS + 1), 1)
  assert.deepEqual(state(db), before)
})

test('an expired reservation ID is treated as a new reservation after the retry retention period', () => {
  using db = database()
  const value = request()
  reserve(db, value, POLICY, 1)
  reserve(db, value, POLICY, GALLERY_RATE_LIMIT_LEDGER_RETENTION_SECONDS + 1)
  assert.deepEqual(state(db), { short_counter: 1, long_counter: 1 })
})

test('storage exceptions roll back and fail closed', () => {
  using db = database()
  db.failAfterRuns = 2
  assert.equal(reserveGalleryRateLimit(db, request(), 'create-draft', POLICY, 1).status, 'DB_FAILURE')
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM rate_limit_state').get().count, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM rate_limit_reservations').get().count, 0)
})

test('protocol rejects illegal actions, fields, IDs, and sensitive payloads', () => {
  for (const value of [
    { protocolVersion: '2', action: 'create-draft', reservationId: id() },
    { protocolVersion: '1', action: 'unknown', reservationId: id() },
    { protocolVersion: '1', action: 'create-draft', reservationId: 'short' },
    { ...request(), quota: 999 },
    { ...request(), ip: '127.0.0.1' },
    { ...request(), uploadToken: 'secret' },
  ]) assert.throws(() => parseGalleryRateLimitRequest(value), /Invalid Gallery rate limit request/)
})

test('malformed policy and database constraint failures fail closed', () => {
  using db = database()
  assert.equal(reserve(db, request(), { ...POLICY, shortQuota: 0 }, 1).status, 'DB_FAILURE')
  db.exec('PRAGMA ignore_check_constraints=ON')
  db.prepare(`INSERT INTO rate_limit_state VALUES (1,'create-draft','v',60,0,-1,3600,0,0,0)`).run()
  db.exec('PRAGMA ignore_check_constraints=OFF')
  assert.equal(reserve(db, request(), POLICY, 1).status, 'DB_FAILURE')
})

test('parallel SQLite connections cannot grant above the strict quota', async () => {
  const filename = path.join(tmpdir(), `gallery-do-state-${crypto.randomUUID()}.sqlite`)
  try {
    { using setup = new DatabaseSync(filename); setup.exec(GALLERY_RATE_LIMIT_SCHEMA_SQL); setup.exec('PRAGMA journal_mode=WAL') }
    const results = await Promise.all(Array.from({ length: 8 }, (_, index) => concurrentReserve(filename, index)))
    assert.equal(results.filter((value) => value === 'GRANTED').length, 2)
    assert.equal(results.filter((value) => value === 'RATE_LIMITED').length, 6)
    using check = new DatabaseSync(filename)
    assert.deepEqual(state(check), { short_counter: 2, long_counter: 2 })
  } finally {
    await rm(filename, { force: true }); await rm(`${filename}-wal`, { force: true }); await rm(`${filename}-shm`, { force: true })
  }
})

function database() {
  return new LocalSqliteStorage(':memory:')
}

class LocalSqliteStorage extends DatabaseSync {
  failAfterRuns = Infinity
  #runs = 0

  constructor(filename) {
    super(filename)
    this.exec(GALLERY_RATE_LIMIT_SCHEMA_SQL)
    this.exec('PRAGMA busy_timeout=5000')
  }

  transactionSync(callback) {
    this.exec('BEGIN IMMEDIATE')
    const executor = {
      run: (sql, ...bindings) => {
        this.#runs += 1
        if (this.#runs === this.failAfterRuns) throw new Error('injected storage failure')
        const result = this.prepare(sql).run(...bindings)
        return { changes: Number(result.changes) }
      },
      get: (sql, ...bindings) => this.prepare(sql).get(...bindings),
    }
    try {
      const result = callback(executor)
      if (result && typeof result.then === 'function') throw new Error('transaction callback must be synchronous')
      this.exec('COMMIT')
      return result
    } catch (error) {
      try { this.exec('ROLLBACK') } catch { /* fail closed */ }
      throw error
    }
  }
}

function reserve(db, value, policy, now, objectAction = 'create-draft') {
  return reserveGalleryRateLimit(db, value, objectAction, policy, now)
}

function state(db) {
  const row = db.prepare('SELECT short_counter, long_counter FROM rate_limit_state').get()
  return row ? { short_counter: row.short_counter, long_counter: row.long_counter } : undefined
}

function ledgerCount(db) {
  return db.prepare('SELECT COUNT(*) AS count FROM rate_limit_reservations').get().count
}

function ledgerRow(db, reservationId) {
  return db.prepare('SELECT * FROM rate_limit_reservations WHERE reservation_id = ?').get(reservationId)
}

function request(action = 'create-draft') {
  return { protocolVersion: '1', action, reservationId: id() }
}

function id() {
  sequence += 1
  return `reservation-${String(sequence).padStart(8, '0')}`
}

function concurrentReserve(filename, index) {
  const moduleUrl = new URL('../gallery-rate-limit-worker/src/rateLimitState.ts', import.meta.url).href
  const source = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { DatabaseSync } from 'node:sqlite';
    const { reserveGalleryRateLimit } = await import(workerData.moduleUrl);
    const db = new DatabaseSync(workerData.filename);
    db.exec('PRAGMA busy_timeout=5000');
    const storage = { transactionSync(callback) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const executor = {
          run(sql, ...bindings) { const value=db.prepare(sql).run(...bindings); return {changes:Number(value.changes)} },
          get(sql, ...bindings) { return db.prepare(sql).get(...bindings) },
        };
        const value=callback(executor); db.exec('COMMIT'); return value;
      } catch (error) { try { db.exec('ROLLBACK') } catch {}; throw error }
    }};
    const result=reserveGalleryRateLimit(storage, workerData.request, 'create-draft', workerData.policy, 1);
    db.close(); parentPort.postMessage(result.status);
  `
  return new Promise((resolve, reject) => {
    const worker = new Worker(source, {
      eval: true,
      type: 'module',
      workerData: {
        moduleUrl, filename,
        request: { protocolVersion: '1', action: 'create-draft', reservationId: `parallel-reservation-${String(index).padStart(3, '0')}` },
        policy: POLICY,
      },
    })
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', (code) => { if (code !== 0) reject(new Error(`worker exited ${code}`)) })
  })
}
