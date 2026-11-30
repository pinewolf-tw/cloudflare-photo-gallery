import assert from 'node:assert/strict'
import test from 'node:test'
import { createCleanupWorker } from '../gallery-cleanup-worker/src/index.ts'

const id = '00000000-0000-4000-8000-000000000001'
const other = '00000000-0000-4000-8000-000000000002'
const worker = createCleanupWorker('production')

function fixture({ target = id, database = id, bucket = id, enabled = 'true', environment = 'production' } = {}) {
  const calls = { identity: 0, marker: 0, candidates: 0, deletes: 0 }
  const env = {
    GALLERY_CLEANUP_TARGET_ID: target, GALLERY_CLEANUP_ENABLED: enabled, GALLERY_ENVIRONMENT: environment,
    GALLERY_DB: {
      prepare(sql) {
        if (sql.startsWith('SELECT target_id ')) {
          calls.identity++
          return { first: async () => database && { target_id: database } }
        }
        assert.match(sql, /^SELECT gallery_photos.id /)
        calls.candidates++
        return { bind: () => ({ all: async () => ({ results: [] }) }) }
      },
    },
    GALLERY_BUCKET: {
      get: async (key) => {
        assert.equal(key, 'gallery-system/cleanup-target')
        calls.marker++
        return bucket && { size: bucket.length, text: async () => bucket }
      },
      delete: async () => { calls.deletes++ },
    },
  }
  return { calls, env }
}

test('cleanup only enumerates candidates after the worker, D1 and R2 agree on the target', async () => {
  const { calls, env } = fixture()
  await worker.scheduled({}, env)
  assert.deepEqual(calls, { identity: 1, marker: 1, candidates: 1, deletes: 0 })
})

test('disabled cleanup and mismatched resources never enumerate candidates or delete', async () => {
  for (const [options, identity, marker] of [
    [{ enabled: 'false' }, 0, 0], [{ environment: 'preview-test' }, 0, 0],
    [{ target: '' }, 0, 0], [{ database: null }, 1, 0], [{ database: other }, 1, 0],
    [{ bucket: null }, 1, 1], [{ bucket: other }, 1, 1],
  ]) {
    const { calls, env } = fixture(options)
    await worker.scheduled({}, env)
    assert.deepEqual(calls, { identity, marker, candidates: 0, deletes: 0 })
  }
})
