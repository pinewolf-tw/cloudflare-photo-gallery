-- Local SQLite prototype only. This is not a Gallery migration.
CREATE TABLE gallery_rate_limit_buckets (
  fingerprint TEXT NOT NULL CHECK (
    length(fingerprint) = 64
    AND fingerprint NOT GLOB '*[^0-9a-f]*'
  ),
  action TEXT NOT NULL CHECK (action IN ('create-draft', 'upload-attempt', 'finalize-attempt')),
  window_seconds INTEGER NOT NULL CHECK (window_seconds > 0),
  bucket_start INTEGER NOT NULL CHECK (bucket_start >= 0),
  counter INTEGER NOT NULL CHECK (counter > 0),
  expires_at INTEGER NOT NULL CHECK (expires_at >= bucket_start + window_seconds),
  PRIMARY KEY (fingerprint, action, window_seconds, bucket_start)
) WITHOUT ROWID;

CREATE INDEX idx_gallery_rate_limit_buckets_expiry
  ON gallery_rate_limit_buckets (expires_at);

-- name: reserve-permit
-- Bind order: fingerprint, action, window_seconds, bucket_start, expires_at, quota.
-- A returned row means the atomic reservation succeeded. No row means quota was reached.
INSERT INTO gallery_rate_limit_buckets (
  fingerprint, action, window_seconds, bucket_start, counter, expires_at
) VALUES (?, ?, ?, ?, 1, ?)
ON CONFLICT (fingerprint, action, window_seconds, bucket_start)
DO UPDATE SET
  counter = gallery_rate_limit_buckets.counter + 1,
  expires_at = max(gallery_rate_limit_buckets.expires_at, excluded.expires_at)
WHERE gallery_rate_limit_buckets.counter < ?
RETURNING counter, bucket_start, window_seconds, expires_at;

-- name: cleanup-expired
-- Bind order: current UTC epoch seconds.
DELETE FROM gallery_rate_limit_buckets WHERE expires_at <= ?;
