import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

const cloudflareWorkersMock = encodeURIComponent(`
  export class DurableObject {
    constructor(ctx, env) { this.ctx = ctx; this.env = env }
  }
`)
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      return { url: `data:text/javascript,${cloudflareWorkersMock}`, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

const workerModuleUrl = new URL('../gallery-rate-limit-worker/src/galleryRateLimitDurableObject.ts', import.meta.url)
const indexModuleUrl = new URL('../gallery-rate-limit-worker/src/index.ts', import.meta.url)
const productionIndexModuleUrl = new URL('../gallery-rate-limit-worker/src/index.production.ts', import.meta.url)
const policyModuleUrl = new URL('../gallery-rate-limit-worker/src/galleryRateLimitPolicy.ts', import.meta.url)
const {
  DurableObjectGalleryRateLimitSqlExecutor,
  GalleryProductionRateLimitDurableObject,
  GalleryRateLimitDurableObject,
  GALLERY_RATE_LIMIT_POLICY_STATUS,
  GALLERY_RATE_LIMIT_PRODUCTION_POLICY_STATUS,
} = await import(workerModuleUrl)
const {
  GALLERY_RATE_LIMIT_PRODUCTION_ARTIFACT,
  isProductionRateLimitActivationAllowed,
  verifyGalleryRateLimitManifestIntegrity,
} = await import(policyModuleUrl)

const ACTIONS = ['create-draft', 'upload-attempt', 'finalize-attempt']
const METHODS = {
  'create-draft': 'reserveCreateDraft',
  'upload-attempt': 'reserveUploadAttempt',
  'finalize-attempt': 'reserveFinalizeAttempt',
}
let idSequence = 0

test('all three RPC methods enforce the approved Preview server-side policy', () => {
  for (const action of ACTIONS) {
    using harness = objectHarness(action)
    const result = harness.object[METHODS[action]](request(action))
    assert.equal(result.protocolVersion, '1')
    assert.equal(result.status, 'GRANTED')
    assert.equal(harness.db.prepare('SELECT COUNT(*) AS count FROM rate_limit_state').get().count, 1)
    assert.equal(harness.db.prepare('SELECT COUNT(*) AS count FROM rate_limit_reservations').get().count, 1)
    assert.equal(harness.metrics.transactionCalls, 2, 'schema and reservation transactions must run')
  }
})

test('requests cannot override or bypass the approved server-side policy', () => {
  for (const value of [
    request('upload-attempt'),
    { ...request('create-draft'), protocolVersion: '2' },
    { ...request('create-draft'), policyApproved: true },
    { ...request('create-draft'), policyStatus: 'APPROVED_PREVIEW_POLICY_V1' },
    { ...request('create-draft'), quota: 999, shortWindowSeconds: 1 },
  ]) {
    using harness = objectHarness('create-draft')
    assert.equal(harness.object.reserveCreateDraft(value).status, 'DB_FAILURE')
    assert.equal(harness.db.prepare('SELECT COUNT(*) AS count FROM rate_limit_state').get().count, 0)
    assert.equal(harness.db.prepare('SELECT COUNT(*) AS count FROM rate_limit_reservations').get().count, 0)
    assert.equal(harness.metrics.transactionCalls, 1)
  }
})

test('RPC method cannot operate an object routed for a different action', () => {
  using harness = objectHarness('upload-attempt')
  assert.equal(harness.object.reserveCreateDraft(request('create-draft')).status, 'DB_FAILURE')
  assert.equal(harness.db.prepare('SELECT COUNT(*) AS count FROM rate_limit_state').get().count, 0)
  assert.equal(harness.metrics.transactionCalls, 1)
})

test('undefined, empty, malformed, and invalid-fingerprint object identities fail before storage', () => {
  for (const name of [
    undefined,
    '',
    'gallery-rate-limit:v1:create-draft:not-hex',
    `gallery-rate-limit:v1:unknown:${'a'.repeat(64)}`,
    `gallery-rate-limit:v1:create-draft:${'A'.repeat(64)}`,
    `gallery-rate-limit:v1:create-draft:${'a'.repeat(63)}`,
  ]) {
    using context = mockContext(name)
    assert.throws(() => new GalleryRateLimitDurableObject(context.ctx, {}), /Invalid Gallery rate limit object identity/)
    assert.equal(context.metrics.transactionCalls, 0)
    assert.deepEqual(context.tableNames(), [])
  }
})

test('SQL adapter returns undefined for zero rows and fails closed for multiple rows', () => {
  const zero = new TrackingSql([cursor([])])
  assert.equal(new DurableObjectGalleryRateLimitSqlExecutor(zero).get('SELECT 1'), undefined)
  assert.equal(zero.cursors[0].consumed, true)

  const multiple = new TrackingSql([cursor([{ value: 1 }, { value: 2 }])])
  assert.throws(() => new DurableObjectGalleryRateLimitSqlExecutor(multiple).get('SELECT 1'), /multiple rows/)
  assert.equal(multiple.cursors[0].consumed, true)
})

test('SQL adapter fully consumes write cursors and reports rowsWritten', () => {
  const tracked = cursor([], 7)
  const sql = new TrackingSql([tracked])
  assert.deepEqual(new DurableObjectGalleryRateLimitSqlExecutor(sql).run('DELETE FROM x'), { changes: 7 })
  assert.equal(tracked.consumed, true)
})

test('constructor initializes the fixed schema atomically and repeat construction is idempotent', () => {
  using context = mockContext(validObjectName('create-draft'))
  new GalleryRateLimitDurableObject(context.ctx, { GALLERY_RATE_LIMIT_ENVIRONMENT: 'preview' })
  new GalleryRateLimitDurableObject(context.ctx, { GALLERY_RATE_LIMIT_ENVIRONMENT: 'preview' })
  assert.deepEqual(context.tableNames(), ['rate_limit_reservations', 'rate_limit_state'])
  assert.equal(context.metrics.transactionCalls, 2)
})

test('second or third schema statement failure rolls back all schema and constructor cannot produce an object', () => {
  for (const failSchemaStatement of [2, 3]) {
    using context = mockContext(validObjectName('create-draft'), { failSchemaStatement })
    let object
    assert.throws(() => {
      object = new GalleryRateLimitDurableObject(context.ctx, { GALLERY_RATE_LIMIT_ENVIRONMENT: 'preview' })
    }, /injected schema failure/)
    assert.equal(object, undefined)
    assert.deepEqual(context.tableNames(), [])
    assert.equal(context.metrics.rollbacks, 1)
  }
})

test('request cannot override the fixed approved deployment policy', () => {
  using harness = objectHarness('create-draft')
  assert.equal(GALLERY_RATE_LIMIT_POLICY_STATUS, 'APPROVED_PREVIEW_POLICY_V1')
  const result = harness.object.reserveCreateDraft({ ...request('create-draft'), shortQuota: 999, shortWindowSeconds: 1 })
  assert.equal(result.status, 'DB_FAILURE')
  assert.equal(harness.db.prepare('SELECT COUNT(*) AS count FROM rate_limit_state').get().count, 0)
  assert.equal(harness.metrics.transactionCalls, 1)
})

test('Production policy has a separate approved identity and initializes SQLite only after approval', async () => {
  assert.equal(GALLERY_RATE_LIMIT_PRODUCTION_POLICY_STATUS, 'APPROVED_PRODUCTION_POLICY_V1')
  using harness = productionObjectHarness('create-draft', { environment: 'production' })
  const result = await harness.object.reserveCreateDraft(request('create-draft'))
  assert.equal(result.status, 'GRANTED')
  assert.deepEqual(harness.context.tableNames(), ['rate_limit_reservations', 'rate_limit_state'])
  assert.equal(harness.metrics.transactionCalls, 2)
})

test('Production activation rejects misconfigured environment and cannot fall back to Preview policy', async () => {
  for (const environment of ['preview', undefined, '', 'Production']) {
    using harness = productionObjectHarness('create-draft', { environment })
    const result = await harness.object.reserveCreateDraft(request('create-draft'))
    assert.equal(result.code, 'RATE_LIMIT_UNAVAILABLE')
    assert.deepEqual(harness.context.tableNames(), [])
    assert.equal(harness.metrics.transactionCalls, 0)
  }
})

test('Production activation requires exact identity, approval statuses, and manifest integrity', async () => {
  const manifest = JSON.parse(await readFile(
    new URL('../gallery-rate-limit-worker/policy/production-v1.pending.json', import.meta.url),
    'utf8',
  ))
  assert.equal(await verifyGalleryRateLimitManifestIntegrity(
    manifest,
    GALLERY_RATE_LIMIT_PRODUCTION_ARTIFACT.manifestDigest,
  ), true)
  assert.equal(await isProductionRateLimitActivationAllowed(
    'production',
    'PENDING_PRODUCTION_POLICY_APPROVAL',
    manifest,
  ), false)
  assert.equal(await isProductionRateLimitActivationAllowed(
    'production',
    'APPROVED_PRODUCTION_POLICY_V1',
    manifest,
  ), true)

  for (const changed of [
    { ...manifest, policyId: 'gallery-simple-v1-preview-rate-limit' },
    { ...manifest, policyId: 'wrong-policy' },
    { ...manifest, version: 'preview-v1' },
    { ...manifest, version: 'wrong-version' },
    { ...manifest, environment: 'preview' },
    { ...manifest, environment: undefined },
    { ...manifest, status: 'PENDING_APPROVAL' },
  ]) {
    assert.equal(await isProductionRateLimitActivationAllowed(
      'production',
      'APPROVED_PRODUCTION_POLICY_V1',
      changed,
    ), false)
  }

  const tampered = structuredClone(manifest)
  tampered.actions['create-draft'].short.quota += 1
  assert.equal(await verifyGalleryRateLimitManifestIntegrity(
    tampered,
    GALLERY_RATE_LIMIT_PRODUCTION_ARTIFACT.manifestDigest,
  ), false)
  assert.equal(await verifyGalleryRateLimitManifestIntegrity(manifest, '0'.repeat(64)), false)
  const missing = structuredClone(manifest)
  delete missing.integrity
  assert.equal(await verifyGalleryRateLimitManifestIntegrity(
    missing,
    GALLERY_RATE_LIMIT_PRODUCTION_ARTIFACT.manifestDigest,
  ), false)
})

test('Approved Production quotas enforce short and long fixed windows for every action', async () => {
  const quota = {
    'create-draft': { short: 3, long: 10 },
    'upload-attempt': { short: 12, long: 60 },
    'finalize-attempt': { short: 10, long: 30 },
  }
  const originalNow = Date.now
  try {
    for (const action of ACTIONS) {
      using harness = productionObjectHarness(action, { environment: 'production' })
      let epoch = 1_800_000_000
      Date.now = () => epoch * 1_000
      for (let index = 0; index < quota[action].short; index += 1) {
        assert.equal((await harness.object[METHODS[action]](request(action))).status, 'GRANTED')
      }
      const shortBlocked = await harness.object[METHODS[action]](request(action))
      assert.equal(shortBlocked.status, 'RATE_LIMITED')
      assert.deepEqual(shortBlocked.blockedWindows, ['short'])

      let granted = quota[action].short
      while (granted < quota[action].long) {
        epoch += 60
        const inWindow = Math.min(quota[action].short, quota[action].long - granted)
        for (let index = 0; index < inWindow; index += 1) {
          assert.equal((await harness.object[METHODS[action]](request(action))).status, 'GRANTED')
        }
        granted += inWindow
      }
      epoch += 60
      const longBlocked = await harness.object[METHODS[action]](request(action))
      assert.equal(longBlocked.status, 'RATE_LIMITED')
      assert.ok(longBlocked.blockedWindows.includes('long'))
    }
  } finally {
    Date.now = originalNow
  }
})

test('Approved Production reservation replay does not debit quota twice', async () => {
  using harness = productionObjectHarness('create-draft', { environment: 'production' })
  const fixedRequest = request('create-draft')
  assert.equal((await harness.object.reserveCreateDraft(fixedRequest)).status, 'GRANTED')
  assert.equal((await harness.object.reserveCreateDraft(fixedRequest)).status, 'GRANTED')
  assert.equal(harness.db.prepare('SELECT short_counter FROM rate_limit_state').get().short_counter, 1)
  assert.equal(harness.db.prepare('SELECT COUNT(*) AS count FROM rate_limit_reservations').get().count, 1)
})

test('Approved Production SQLite initialization failure remains fail closed', async () => {
  using harness = productionObjectHarness('create-draft', {
    environment: 'production',
    failSchemaStatement: 2,
  })
  const result = await harness.object.reserveCreateDraft(request('create-draft'))
  assert.equal(result.code, 'RATE_LIMIT_UNAVAILABLE')
  assert.deepEqual(harness.context.tableNames(), [])
  assert.equal(harness.metrics.rollbacks, 1)
})

test('module import has no storage or network side effect and exports no public fetch handler', async () => {
  let fetchCalls = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { fetchCalls += 1; throw new Error('unexpected fetch') }
  try {
    const imported = await import(`${indexModuleUrl.href}?isolation=${crypto.randomUUID()}`)
    assert.equal(imported.default, undefined)
    assert.equal(typeof imported.GalleryRateLimitDurableObject, 'function')
    const productionImported = await import(`${productionIndexModuleUrl.href}?isolation=${crypto.randomUUID()}`)
    assert.equal(productionImported.default, undefined)
    assert.equal(typeof productionImported.GalleryRateLimitDurableObject, 'function')
    assert.notEqual(productionImported.GalleryRateLimitDurableObject, imported.GalleryRateLimitDurableObject)
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('wrangler config uses an isolated declarative SQLite DO export and one binding', async () => {
  const raw = await readFile(new URL('../gallery-rate-limit-worker/wrangler.preview.example.jsonc', import.meta.url), 'utf8')
  const config = JSON.parse(raw)
  assert.equal(config.name, 'replace-gallery-rate-limit-preview')
  assert.equal(config.main, 'src/index.ts')
  assert.equal(config.compatibility_date, '2026-10-22')
  assert.equal(config.workers_dev, false)
  assert.equal(config.preview_urls, false)
  assert.equal('routes' in config, false)
  assert.equal('migrations' in config, false)
  assert.deepEqual(config.vars, { GALLERY_RATE_LIMIT_ENVIRONMENT: 'preview' })
  assert.deepEqual(config.exports, {
    GalleryRateLimitDurableObject: { type: 'durable-object', storage: 'sqlite' },
  })
  assert.equal(config.durable_objects.bindings.length, 1)
  assert.deepEqual(config.durable_objects.bindings, [{ name: 'GALLERY_RATE_LIMITER', class_name: 'GalleryRateLimitDurableObject' }])
  for (const forbidden of [
    'd1_databases', 'r2_buckets', 'kv_namespaces', 'queues', 'services',
    'assets', 'triggers', 'routes',
  ]) {
    assert.equal(forbidden in config, false)
  }
  assert.equal(GALLERY_RATE_LIMIT_POLICY_STATUS, 'APPROVED_PREVIEW_POLICY_V1')
})

test('Production Wrangler config uses a separate script and approved policy identity', async () => {
  const config = JSON.parse(await readFile(
    new URL('../gallery-rate-limit-worker/wrangler.example.jsonc', import.meta.url),
    'utf8',
  ))
  const manifest = JSON.parse(await readFile(
    new URL('../gallery-rate-limit-worker/policy/production-v1.pending.json', import.meta.url),
    'utf8',
  ))
  assert.equal(config.name, 'replace-gallery-rate-limit')
  assert.equal(config.main, 'src/index.production.ts')
  assert.equal(config.workers_dev, false)
  assert.equal(config.preview_urls, false)
  assert.equal('routes' in config, false)
  assert.deepEqual(config.vars, { GALLERY_RATE_LIMIT_ENVIRONMENT: 'production' })
  assert.deepEqual(config.durable_objects.bindings, [
    { name: 'GALLERY_RATE_LIMITER', class_name: 'GalleryRateLimitDurableObject' },
  ])
  assert.deepEqual(config.exports, {
    GalleryRateLimitDurableObject: { type: 'durable-object', storage: 'sqlite' },
  })
  assert.equal(manifest.policyId, 'gallery-simple-v1-production-rate-limit')
  assert.equal(manifest.version, 'production-v1')
  assert.equal(manifest.environment, 'production')
  assert.equal(manifest.status, 'APPROVED')
  assert.notEqual(manifest.policyId, 'gallery-simple-v1-preview-rate-limit')
  assert.notEqual(manifest.status, 'PENDING_APPROVAL')
})

function objectHarness(action, options = {}) {
  const context = mockContext(validObjectName(action), options)
  const object = new GalleryRateLimitDurableObject(context.ctx, {
    GALLERY_RATE_LIMIT_ENVIRONMENT: options.environment ?? 'preview',
  })
  return { object, db: context.db, metrics: context.metrics, context, [Symbol.dispose]() { context[Symbol.dispose]() } }
}

function productionObjectHarness(action, options = {}) {
  const context = mockContext(validObjectName(action), options)
  const object = new GalleryProductionRateLimitDurableObject(context.ctx, {
    GALLERY_RATE_LIMIT_ENVIRONMENT: options.environment,
  })
  return { object, db: context.db, metrics: context.metrics, context, [Symbol.dispose]() { context[Symbol.dispose]() } }
}

function mockContext(name, options = {}) {
  const db = new DatabaseSync(':memory:')
  const sql = sqliteSql(db)
  const metrics = { transactionCalls: 0, rollbacks: 0, sqlCalls: 0 }
  const storage = {
    sql,
    transactionSync(callback) {
      metrics.transactionCalls += 1
      db.exec('BEGIN IMMEDIATE')
      const originalExec = sql.exec
      let statementInTransaction = 0
      sql.exec = (query, ...bindings) => {
        metrics.sqlCalls += 1
        statementInTransaction += 1
        if (metrics.transactionCalls === 1 && statementInTransaction === options.failSchemaStatement) {
          throw new Error('injected schema failure')
        }
        return originalExec(query, ...bindings)
      }
      try {
        const value = callback()
        if (value && typeof value.then === 'function') throw new Error('async transaction callback')
        db.exec('COMMIT')
        return value
      } catch (error) {
        try { db.exec('ROLLBACK'); metrics.rollbacks += 1 } catch { /* fail closed */ }
        throw error
      } finally {
        sql.exec = originalExec
      }
    },
  }
  const ctx = {
    id: { name },
    storage,
  }
  return {
    ctx,
    db,
    metrics,
    tableNames() {
      return db.prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`).all().map((row) => row.name)
    },
    [Symbol.dispose]() { db.close() },
  }
}

function validObjectName(action) {
  return `gallery-rate-limit:v1:${action}:${'a'.repeat(64)}`
}

function sqliteSql(db) {
  return {
    exec(query, ...bindings) {
      const trimmed = query.trim()
      if (/^(SELECT|WITH|PRAGMA)/i.test(trimmed)) {
        const rows = db.prepare(query).all(...bindings)
        return cursor(rows, 0)
      }
      const result = db.prepare(query).run(...bindings)
      return cursor([], Number(result.changes))
    },
  }
}

class TrackingSql {
  constructor(cursors) { this.cursors = cursors }
  exec() {
    const value = this.cursors.shift()
    if (!value) throw new Error('missing mock cursor')
    this.cursors.push(value)
    return value
  }
}

function cursor(rows, rowsWritten = 0) {
  return {
    rowsWritten,
    consumed: false,
    *[Symbol.iterator]() {
      for (const row of rows) yield row
      this.consumed = true
    },
  }
}

function request(action) {
  idSequence += 1
  return { protocolVersion: '1', action, reservationId: `worker-reservation-${String(idSequence).padStart(6, '0')}` }
}
