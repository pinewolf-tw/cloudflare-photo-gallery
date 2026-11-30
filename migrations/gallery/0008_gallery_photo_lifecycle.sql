CREATE TABLE gallery_retention_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  pending_days INTEGER NOT NULL CHECK (typeof(pending_days) = 'integer' AND pending_days BETWEEN 1 AND 3650)
);
INSERT INTO gallery_retention_settings(singleton,pending_days) VALUES(1,30);

-- Existing rejection deadlines are preserved. Legacy pending photos receive
-- a full window from migration, including rows whose old submission is older.
UPDATE gallery_photos
SET purge_after = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || COALESCE((SELECT pending_days FROM gallery_retention_settings WHERE singleton=1), 30) || ' days')
WHERE status = 'pending' AND purge_after IS NULL;

CREATE TRIGGER gallery_pending_photo_deadline
AFTER UPDATE OF status ON gallery_photos
WHEN OLD.status != 'pending' AND NEW.status = 'pending'
BEGIN
  UPDATE gallery_photos
  SET purge_after = strftime('%Y-%m-%dT%H:%M:%fZ', NEW.updated_at, '+' || COALESCE((SELECT pending_days FROM gallery_retention_settings WHERE singleton=1), 30) || ' days')
  WHERE id = NEW.id;
END;

-- An operator must register the intended database and bucket before enabling cleanup.
CREATE TABLE gallery_cleanup_target (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  target_id TEXT NOT NULL CHECK (length(target_id) = 36)
);

CREATE TABLE gallery_photo_cleanup (
  photo_id TEXT PRIMARY KEY REFERENCES gallery_photos(id) ON DELETE RESTRICT,
  owner TEXT,
  lease_until INTEGER,
  retry_after INTEGER NOT NULL DEFAULT 0,
  CHECK ((owner IS NULL) = (lease_until IS NULL))
);

-- Preserve the existing history deletion protection outside a claimed purge.
DROP TRIGGER gallery_admin_preview_attempt_delete_disabled;
CREATE TRIGGER gallery_admin_preview_attempt_delete_disabled
BEFORE DELETE ON gallery_admin_preview_attempts
WHEN NOT EXISTS (
  SELECT 1 FROM gallery_photo_cleanup c JOIN gallery_photos p ON p.id = c.photo_id
  WHERE c.photo_id = OLD.photo_id AND c.owner IS NOT NULL AND p.status = 'deleting'
)
BEGIN
  SELECT RAISE(ABORT, 'admin preview attempt history deletion is not enabled');
END;

DROP TRIGGER gallery_admin_preview_delete_disabled;
CREATE TRIGGER gallery_admin_preview_delete_disabled
BEFORE DELETE ON gallery_admin_preview_derivatives
WHEN NOT EXISTS (
  SELECT 1 FROM gallery_photo_cleanup c JOIN gallery_photos p ON p.id = c.photo_id
  WHERE c.photo_id = OLD.photo_id AND c.owner IS NOT NULL AND p.status = 'deleting'
)
BEGIN
  SELECT RAISE(ABORT, 'admin preview derivative deletion is not enabled');
END;
