-- Local SQLite prototype only. This is not a Gallery migration.
CREATE TABLE gallery_rate_limit_dual_buckets (
  fingerprint TEXT NOT NULL CHECK (
    length(fingerprint) = 64
    AND fingerprint NOT GLOB '*[^0-9a-f]*'
  ),
  action TEXT NOT NULL CHECK (action IN ('create-draft', 'upload-attempt', 'finalize-attempt')),
  short_window_seconds INTEGER NOT NULL CHECK (short_window_seconds > 0),
  short_bucket_start INTEGER NOT NULL CHECK (
    short_bucket_start >= 0
    AND short_bucket_start % short_window_seconds = 0
  ),
  short_counter INTEGER NOT NULL CHECK (short_counter > 0),
  long_window_seconds INTEGER NOT NULL CHECK (
    long_window_seconds > short_window_seconds
  ),
  long_bucket_start INTEGER NOT NULL CHECK (
    long_bucket_start >= 0
    AND long_bucket_start % long_window_seconds = 0
  ),
  long_counter INTEGER NOT NULL CHECK (long_counter > 0),
  last_reservation_id TEXT NOT NULL CHECK (
    length(last_reservation_id) BETWEEN 16 AND 128
    AND last_reservation_id NOT GLOB '*[^A-Za-z0-9_.:-]*'
  ),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY (fingerprint, action)
) WITHOUT ROWID;

CREATE INDEX idx_gallery_rate_limit_dual_updated
  ON gallery_rate_limit_dual_buckets (updated_at);

-- name: reserve-dual-window
-- Bind order:
-- fingerprint, action,
-- short_window_seconds, short_bucket_start,
-- long_window_seconds, long_bucket_start,
-- reservation_id, updated_at,
-- short_quota, long_quota.
INSERT INTO gallery_rate_limit_dual_buckets (
  fingerprint, action,
  short_window_seconds, short_bucket_start, short_counter,
  long_window_seconds, long_bucket_start, long_counter,
  last_reservation_id, updated_at
) VALUES (?, ?, ?, ?, 1, ?, ?, 1, ?, ?)
ON CONFLICT (fingerprint, action) DO UPDATE SET
  short_window_seconds = excluded.short_window_seconds,
  short_bucket_start = excluded.short_bucket_start,
  short_counter = CASE
    WHEN gallery_rate_limit_dual_buckets.short_window_seconds = excluded.short_window_seconds
      AND gallery_rate_limit_dual_buckets.short_bucket_start = excluded.short_bucket_start
    THEN gallery_rate_limit_dual_buckets.short_counter + 1
    ELSE 1
  END,
  long_window_seconds = excluded.long_window_seconds,
  long_bucket_start = excluded.long_bucket_start,
  long_counter = CASE
    WHEN gallery_rate_limit_dual_buckets.long_window_seconds = excluded.long_window_seconds
      AND gallery_rate_limit_dual_buckets.long_bucket_start = excluded.long_bucket_start
    THEN gallery_rate_limit_dual_buckets.long_counter + 1
    ELSE 1
  END,
  last_reservation_id = excluded.last_reservation_id,
  updated_at = excluded.updated_at
WHERE (
    gallery_rate_limit_dual_buckets.short_window_seconds != excluded.short_window_seconds
    OR gallery_rate_limit_dual_buckets.short_bucket_start != excluded.short_bucket_start
    OR gallery_rate_limit_dual_buckets.short_counter < ?
  )
  AND (
    gallery_rate_limit_dual_buckets.long_window_seconds != excluded.long_window_seconds
    OR gallery_rate_limit_dual_buckets.long_bucket_start != excluded.long_bucket_start
    OR gallery_rate_limit_dual_buckets.long_counter < ?
  );

-- name: read-dual-window
SELECT * FROM gallery_rate_limit_dual_buckets
WHERE fingerprint = ? AND action = ?;
