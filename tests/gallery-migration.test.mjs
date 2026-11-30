import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

const galleryMigrationUrl = new URL('../migrations/gallery/0001_gallery.sql', import.meta.url)
const rootMigrationsUrl = new URL('../migrations/', import.meta.url)

test('gallery migration is isolated from cheers migrations and executes in local SQLite', async () => {
  const rootEntries = await readdir(rootMigrationsUrl, { withFileTypes: true })
  assert.deepEqual(
    rootEntries.filter((entry) => entry.isFile() && entry.name.endsWith('.sql')).map((entry) => entry.name).sort(),
    [],
  )

  const sql = await readFile(galleryMigrationUrl, 'utf8')
  const database = new DatabaseSync(':memory:')
  try {
    database.exec('PRAGMA foreign_keys = ON;')
    database.exec(sql)
    const tables = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'gallery_%' ORDER BY name",
    ).all().map((row) => row.name)
    assert.deepEqual(tables, [
      'gallery_audit_log',
      'gallery_photos',
      'gallery_reports',
      'gallery_submission_events',
      'gallery_submissions',
    ])

    assert.throws(() => database.prepare(`
      INSERT INTO gallery_audit_log
        (id, actor_type, action, details_json, created_at)
      VALUES ('audit-invalid', 'system', 'test', '{', '2026-10-21T00:00:00.000Z')
    `).run(), /CHECK constraint failed/)

    database.prepare(`
      INSERT INTO gallery_submissions
        (id, source, status, upload_token_hash, upload_token_expires_at, draft_expires_at,
         expected_photo_count, created_at)
      VALUES ('submission-date', 'fan', 'draft', 'hash-date', '2026-10-21T00:15:00.000Z',
              '2026-10-22T00:00:00.000Z', 1, '2026-10-21T00:00:00.000Z')
    `).run()
    assert.throws(() => database.prepare(`
      INSERT INTO gallery_photos
        (id, submission_id, status, sort_order, upload_idempotency_key, taken_date,
         photographer_name, original_object_key, original_sha256, original_mime_type,
         original_bytes, created_at, updated_at)
      VALUES ('photo-date', 'submission-date', 'uploading', 0, 'upload-date', '2023-02-29',
              'Photographer', 'originals/private', '${'a'.repeat(64)}', 'image/jpeg',
              1, '2026-10-21T00:00:00.000Z', '2026-10-21T00:00:00.000Z')
    `).run(), /CHECK constraint failed/)
  } finally {
    database.close()
  }
})
