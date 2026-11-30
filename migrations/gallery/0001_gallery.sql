CREATE TABLE IF NOT EXISTS gallery_submissions (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('fan', 'admin')),
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'uploading', 'pending', 'partially_reviewed', 'completed', 'expired', 'deleting', 'deleted')),
  uploader_nickname TEXT CHECK (uploader_nickname IS NULL OR length(trim(uploader_nickname)) BETWEEN 1 AND 60),
  upload_token_hash TEXT UNIQUE,
  upload_token_expires_at TEXT,
  upload_token_consumed_at TEXT,
  draft_expires_at TEXT NOT NULL,
  expected_photo_count INTEGER NOT NULL CHECK (expected_photo_count > 0),
  uploaded_photo_count INTEGER NOT NULL DEFAULT 0 CHECK (uploaded_photo_count >= 0),
  uploaded_total_bytes INTEGER NOT NULL DEFAULT 0 CHECK (uploaded_total_bytes >= 0),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  last_mutation_id TEXT,
  created_by_admin TEXT,
  client_fingerprint TEXT,
  created_at TEXT NOT NULL,
  finalized_at TEXT,
  deleted_at TEXT,
  CHECK (
    (source = 'fan' AND upload_token_hash IS NOT NULL AND upload_token_expires_at IS NOT NULL
      AND expected_photo_count <= 10)
    OR source = 'admin'
  ),
  CHECK (source = 'admin' OR uploaded_total_bytes <= 104857600)
);

CREATE TABLE IF NOT EXISTS gallery_photos (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'uploading'
    CHECK (status IN ('uploading', 'pending', 'processing', 'approved', 'rejected', 'hidden', 'processing_failed', 'deleting', 'deleted')),
  sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
  upload_idempotency_key TEXT NOT NULL,
  taken_date TEXT NOT NULL CHECK (
    taken_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND taken_date = date(taken_date, '+0 days')
  ),
  photographer_name TEXT NOT NULL CHECK (length(trim(photographer_name)) BETWEEN 1 AND 100),
  pending_photographer_name TEXT
    CHECK (pending_photographer_name IS NULL OR length(trim(pending_photographer_name)) BETWEEN 1 AND 100),
  stadium TEXT CHECK (stadium IS NULL OR length(trim(stadium)) BETWEEN 1 AND 120),
  description TEXT CHECK (description IS NULL OR length(trim(description)) BETWEEN 1 AND 1000),
  original_object_key TEXT NOT NULL UNIQUE,
  original_sha256 TEXT NOT NULL CHECK (length(original_sha256) = 64),
  original_mime_type TEXT NOT NULL CHECK (original_mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  original_bytes INTEGER NOT NULL CHECK (original_bytes BETWEEN 1 AND 10485760),
  original_width INTEGER CHECK (original_width IS NULL OR original_width > 0),
  original_height INTEGER CHECK (original_height IS NULL OR original_height > 0),
  original_orientation INTEGER CHECK (original_orientation IS NULL OR original_orientation BETWEEN 1 AND 8),
  active_display_object_key TEXT UNIQUE,
  active_thumbnail_object_key TEXT UNIQUE,
  active_version INTEGER NOT NULL DEFAULT 0 CHECK (active_version >= 0),
  processing_version INTEGER CHECK (processing_version IS NULL OR processing_version > active_version),
  processing_attempt_id TEXT,
  processing_started_at TEXT,
  processing_error_code TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  last_mutation_id TEXT,
  reviewer_id TEXT,
  reviewed_at TEXT,
  published_at TEXT,
  rejected_at TEXT,
  rejection_reason TEXT,
  purge_after TEXT,
  hidden_at TEXT,
  deleting_at TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (submission_id) REFERENCES gallery_submissions(id) ON DELETE RESTRICT,
  UNIQUE (submission_id, sort_order),
  UNIQUE (submission_id, upload_idempotency_key),
  CHECK (
    active_version = 0
    OR (active_display_object_key IS NOT NULL AND active_thumbnail_object_key IS NOT NULL AND published_at IS NOT NULL)
  ),
  CHECK (
    status != 'rejected'
    OR (rejected_at IS NOT NULL AND purge_after IS NOT NULL)
  ),
  CHECK (
    status != 'deleted'
    OR deleted_at IS NOT NULL
  )
);

CREATE TABLE IF NOT EXISTS gallery_submission_events (
  id TEXT PRIMARY KEY,
  submission_id TEXT,
  event_type TEXT NOT NULL,
  client_fingerprint TEXT,
  content_hash TEXT,
  photo_count INTEGER NOT NULL DEFAULT 0 CHECK (photo_count >= 0),
  byte_count INTEGER NOT NULL DEFAULT 0 CHECK (byte_count >= 0),
  request_id TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (submission_id) REFERENCES gallery_submissions(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS gallery_reports (
  id TEXT PRIMARY KEY,
  photo_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'resolved', 'dismissed')),
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 100),
  details TEXT CHECK (details IS NULL OR length(trim(details)) BETWEEN 1 AND 1000),
  reporter_contact TEXT CHECK (reporter_contact IS NULL OR length(trim(reporter_contact)) BETWEEN 1 AND 200),
  client_fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT,
  resolution_note TEXT,
  FOREIGN KEY (photo_id) REFERENCES gallery_photos(id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS gallery_audit_log (
  id TEXT PRIMARY KEY,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('fan', 'admin', 'system')),
  actor_id TEXT,
  action TEXT NOT NULL,
  submission_id TEXT,
  photo_id TEXT,
  request_id TEXT,
  idempotency_key TEXT,
  details_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details_json)),
  created_at TEXT NOT NULL,
  FOREIGN KEY (submission_id) REFERENCES gallery_submissions(id) ON DELETE SET NULL,
  FOREIGN KEY (photo_id) REFERENCES gallery_photos(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_gallery_submissions_status_created
  ON gallery_submissions (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_gallery_submissions_draft_expiry
  ON gallery_submissions (status, draft_expires_at);
CREATE INDEX IF NOT EXISTS idx_gallery_submissions_client_created
  ON gallery_submissions (client_fingerprint, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_gallery_photos_public_date
  ON gallery_photos (taken_date DESC, published_at DESC, id DESC)
  WHERE status IN ('approved', 'processing', 'processing_failed')
    AND active_version > 0
    AND active_display_object_key IS NOT NULL
    AND active_thumbnail_object_key IS NOT NULL
    AND published_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_gallery_photos_review_queue
  ON gallery_photos (status, created_at, id);
CREATE INDEX IF NOT EXISTS idx_gallery_photos_submission
  ON gallery_photos (submission_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_gallery_photos_sha256
  ON gallery_photos (original_sha256);
CREATE INDEX IF NOT EXISTS idx_gallery_photos_rejected_cleanup
  ON gallery_photos (status, purge_after);
CREATE INDEX IF NOT EXISTS idx_gallery_photos_processing_attempt
  ON gallery_photos (processing_attempt_id);

CREATE INDEX IF NOT EXISTS idx_gallery_events_abuse
  ON gallery_submission_events (client_fingerprint, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_gallery_events_duplicate
  ON gallery_submission_events (client_fingerprint, content_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_gallery_events_created
  ON gallery_submission_events (created_at);

CREATE INDEX IF NOT EXISTS idx_gallery_reports_queue
  ON gallery_reports (status, created_at, id);
CREATE INDEX IF NOT EXISTS idx_gallery_reports_photo
  ON gallery_reports (photo_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_gallery_audit_created
  ON gallery_audit_log (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_gallery_audit_photo
  ON gallery_audit_log (photo_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_gallery_audit_submission
  ON gallery_audit_log (submission_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_gallery_audit_idempotency
  ON gallery_audit_log (actor_type, coalesce(actor_id, ''), action, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
