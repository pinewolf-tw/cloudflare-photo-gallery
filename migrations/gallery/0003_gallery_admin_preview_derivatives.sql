-- Gallery Preview admin-only metadata-free WebP derivative schema foundation.
-- Repository, processor, retry, cleanup, HTTP wiring, and Runtime activation are deferred.

CREATE TABLE gallery_admin_preview_derivatives (
  photo_id TEXT PRIMARY KEY
    REFERENCES gallery_photos(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL
    CHECK (status IN ('PENDING', 'PROCESSING', 'READY', 'FAILED', 'RETIRED')),
  attempt_id TEXT UNIQUE,
  object_key TEXT UNIQUE,
  source_sha256 TEXT,
  mime_type TEXT,
  byte_length INTEGER,
  width INTEGER,
  height INTEGER,
  error_code TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,

  CHECK (length(photo_id) = 42
    AND substr(photo_id, 1, 6) = 'photo_'
    AND substr(photo_id, 15, 1) = '-'
    AND substr(photo_id, 20, 1) = '-'
    AND substr(photo_id, 21, 1) = '4'
    AND substr(photo_id, 25, 1) = '-'
    AND substr(photo_id, 26, 1) IN ('8', '9', 'a', 'b')
    AND substr(photo_id, 30, 1) = '-'
    AND length(replace(substr(photo_id, 7), '-', '')) = 32
    AND replace(substr(photo_id, 7), '-', '') NOT GLOB '*[^0-9a-f]*'),
  CHECK (attempt_id IS NULL OR (
    length(attempt_id) = 44
    AND substr(attempt_id, 1, 8) = 'attempt_'
    AND substr(attempt_id, 17, 1) = '-'
    AND substr(attempt_id, 22, 1) = '-'
    AND substr(attempt_id, 23, 1) = '4'
    AND substr(attempt_id, 27, 1) = '-'
    AND substr(attempt_id, 28, 1) IN ('8', '9', 'a', 'b')
    AND substr(attempt_id, 32, 1) = '-'
    AND length(replace(substr(attempt_id, 9), '-', '')) = 32
    AND replace(substr(attempt_id, 9), '-', '') NOT GLOB '*[^0-9a-f]*'
  )),
  CHECK ((attempt_id IS NULL AND object_key IS NULL) OR (
    attempt_id IS NOT NULL
    AND object_key = 'admin-preview/' || photo_id || '/v' || version || '/' || attempt_id || '/preview.webp'
  )),
  CHECK (source_sha256 IS NULL OR (
    length(source_sha256) = 64 AND source_sha256 NOT GLOB '*[^0-9a-f]*'
  )),
  CHECK (mime_type IS NULL OR mime_type = 'image/webp'),
  CHECK (byte_length IS NULL OR byte_length BETWEEN 1 AND 4194304),
  CHECK (width IS NULL OR width >= 1),
  CHECK (height IS NULL OR height >= 1),
  CHECK (error_code IS NULL OR (
    length(error_code) BETWEEN 1 AND 64
    AND substr(error_code, 1, 1) GLOB '[A-Z]'
    AND error_code NOT GLOB '*[^A-Z0-9_]*'
  )),
  CHECK (length(created_at) = 24
    AND created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 days') IS created_at),
  CHECK (length(updated_at) = 24
    AND updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0 days') IS updated_at),
  CHECK (completed_at IS NULL OR (
    length(completed_at) = 24
    AND completed_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', completed_at, '+0 days') IS completed_at
  )),
  CHECK (updated_at >= created_at),
  CHECK (completed_at IS NULL OR (completed_at >= created_at AND completed_at <= updated_at)),
  CHECK (
    (status = 'PENDING'
      AND version = 1 AND attempt_id IS NULL AND object_key IS NULL
      AND source_sha256 IS NULL AND mime_type IS NULL AND byte_length IS NULL
      AND width IS NULL AND height IS NULL AND error_code IS NULL AND completed_at IS NULL)
    OR
    (status = 'PROCESSING'
      AND attempt_id IS NOT NULL AND object_key IS NOT NULL
      AND source_sha256 IS NULL AND mime_type IS NULL AND byte_length IS NULL
      AND width IS NULL AND height IS NULL AND error_code IS NULL AND completed_at IS NULL)
    OR
    (status = 'READY'
      AND attempt_id IS NOT NULL AND object_key IS NOT NULL
      AND source_sha256 IS NOT NULL AND mime_type = 'image/webp'
      AND byte_length BETWEEN 1 AND 4194304
      AND width >= 1 AND height >= 1 AND max(width, height) <= 480
      AND error_code IS NULL AND completed_at IS NOT NULL)
    OR
    (status = 'FAILED'
      AND attempt_id IS NOT NULL AND object_key IS NOT NULL
      AND source_sha256 IS NULL AND mime_type IS NULL AND byte_length IS NULL
      AND width IS NULL AND height IS NULL AND error_code IS NOT NULL AND completed_at IS NULL)
    OR status = 'RETIRED'
  )
);

CREATE TABLE gallery_admin_preview_attempts (
  photo_id TEXT NOT NULL REFERENCES gallery_photos(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK (version >= 2),
  attempt_id TEXT NOT NULL UNIQUE,
  exact_object_key TEXT NOT NULL UNIQUE,
  attempt_status TEXT NOT NULL
    CHECK (attempt_status IN ('PROCESSING', 'READY', 'FAILED', 'RETIRED')),
  source_sha256 TEXT,
  put_outcome TEXT NOT NULL
    CHECK (put_outcome IN ('UNKNOWN', 'STORED', 'FAILED', 'AMBIGUOUS')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  PRIMARY KEY (photo_id, version),
  CHECK (length(attempt_id) = 44
    AND substr(attempt_id, 1, 8) = 'attempt_'
    AND substr(attempt_id, 17, 1) = '-'
    AND substr(attempt_id, 22, 1) = '-'
    AND substr(attempt_id, 23, 1) = '4'
    AND substr(attempt_id, 27, 1) = '-'
    AND substr(attempt_id, 28, 1) IN ('8', '9', 'a', 'b')
    AND substr(attempt_id, 32, 1) = '-'
    AND length(replace(substr(attempt_id, 9), '-', '')) = 32
    AND replace(substr(attempt_id, 9), '-', '') NOT GLOB '*[^0-9a-f]*'),
  CHECK (exact_object_key =
    'admin-preview/' || photo_id || '/v' || version || '/' || attempt_id || '/preview.webp'),
  CHECK (source_sha256 IS NULL OR (
    length(source_sha256) = 64 AND source_sha256 NOT GLOB '*[^0-9a-f]*'
  )),
  CHECK (length(created_at) = 24
    AND created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 days') IS created_at),
  CHECK (length(updated_at) = 24
    AND updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0 days') IS updated_at),
  CHECK (completed_at IS NULL OR (
    length(completed_at) = 24
    AND completed_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', completed_at, '+0 days') IS completed_at
  )),
  CHECK (updated_at >= created_at),
  CHECK (completed_at IS NULL OR (completed_at >= created_at AND completed_at <= updated_at)),
  CHECK (
    (attempt_status = 'PROCESSING' AND source_sha256 IS NULL
      AND put_outcome = 'UNKNOWN' AND completed_at IS NULL)
    OR
    (attempt_status = 'READY' AND source_sha256 IS NOT NULL
      AND put_outcome = 'STORED' AND completed_at IS NOT NULL)
    OR
    (attempt_status = 'FAILED' AND source_sha256 IS NULL
      AND put_outcome IN ('UNKNOWN', 'FAILED', 'AMBIGUOUS') AND completed_at IS NULL)
    OR attempt_status = 'RETIRED'
  )
);

CREATE INDEX idx_gallery_admin_preview_status
  ON gallery_admin_preview_derivatives(status, updated_at, photo_id);
CREATE INDEX idx_gallery_admin_preview_attempt_status
  ON gallery_admin_preview_attempts(attempt_status, updated_at, photo_id, version);

CREATE TRIGGER gallery_admin_preview_insert_guard
BEFORE INSERT ON gallery_admin_preview_derivatives
WHEN NEW.status != 'PENDING'
  OR NEW.version != 1
  OR NEW.revision != 0
  OR NOT EXISTS (
    SELECT 1 FROM gallery_photos WHERE id = NEW.photo_id AND status = 'pending'
  )
BEGIN
  SELECT RAISE(ABORT, 'admin preview must start as pending version one for a pending photo');
END;

CREATE TRIGGER gallery_admin_preview_transition_guard
BEFORE UPDATE ON gallery_admin_preview_derivatives
WHEN NEW.photo_id != OLD.photo_id
  OR NEW.created_at != OLD.created_at
  OR NEW.revision != OLD.revision + 1
  OR NEW.updated_at < OLD.updated_at
  OR OLD.status = 'RETIRED'
  OR (OLD.attempt_id IS NOT NULL AND NEW.attempt_id IS NOT OLD.attempt_id)
  OR (OLD.object_key IS NOT NULL AND NEW.object_key IS NOT OLD.object_key)
  OR NOT (
    (OLD.status = 'PENDING' AND NEW.status = 'PROCESSING'
      AND OLD.version = 1 AND NEW.version = 2
      AND OLD.attempt_id IS NULL AND OLD.object_key IS NULL
      AND NEW.attempt_id IS NOT NULL AND NEW.object_key IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM gallery_photos WHERE id = OLD.photo_id AND status = 'pending'
      ))
    OR
    (OLD.status = 'PROCESSING' AND NEW.status IN ('READY', 'FAILED')
      AND NEW.version = OLD.version
      AND NEW.attempt_id = OLD.attempt_id AND NEW.object_key = OLD.object_key
      AND (NEW.status != 'READY' OR EXISTS (
        SELECT 1 FROM gallery_photos WHERE id = OLD.photo_id AND status = 'pending'
      )))
    OR
    (OLD.status != 'RETIRED' AND NEW.status = 'RETIRED'
      AND NEW.version = OLD.version
      AND NEW.attempt_id IS OLD.attempt_id AND NEW.object_key IS OLD.object_key
      AND NEW.source_sha256 IS OLD.source_sha256
      AND NEW.mime_type IS OLD.mime_type AND NEW.byte_length IS OLD.byte_length
      AND NEW.width IS OLD.width AND NEW.height IS OLD.height
      AND NEW.error_code IS OLD.error_code AND NEW.completed_at IS OLD.completed_at)
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid admin preview transition');
END;

CREATE TRIGGER gallery_admin_preview_attempt_record_claim
AFTER UPDATE ON gallery_admin_preview_derivatives
WHEN OLD.status = 'PENDING' AND NEW.status = 'PROCESSING'
BEGIN
  INSERT INTO gallery_admin_preview_attempts (
    photo_id, version, attempt_id, exact_object_key, attempt_status,
    source_sha256, put_outcome, created_at, updated_at, completed_at
  ) VALUES (
    NEW.photo_id, NEW.version, NEW.attempt_id, NEW.object_key, 'PROCESSING',
    NULL, 'UNKNOWN', NEW.updated_at, NEW.updated_at, NULL
  );
END;

CREATE TRIGGER gallery_admin_preview_attempt_record_completion
AFTER UPDATE ON gallery_admin_preview_derivatives
WHEN OLD.status = 'PROCESSING' AND NEW.status IN ('READY', 'FAILED')
BEGIN
  UPDATE gallery_admin_preview_attempts
  SET attempt_status = NEW.status,
      source_sha256 = CASE WHEN NEW.status = 'READY' THEN NEW.source_sha256 ELSE NULL END,
      put_outcome = CASE WHEN NEW.status = 'READY' THEN 'STORED' ELSE 'UNKNOWN' END,
      updated_at = NEW.updated_at,
      completed_at = NEW.completed_at
  WHERE photo_id = OLD.photo_id
    AND version = OLD.version
    AND attempt_id = OLD.attempt_id
    AND exact_object_key = OLD.object_key
    AND attempt_status = 'PROCESSING';
  SELECT CASE WHEN changes() != 1
    THEN RAISE(ABORT, 'admin preview attempt history completion mismatch') END;
END;

CREATE TRIGGER gallery_admin_preview_attempt_record_retirement
AFTER UPDATE ON gallery_admin_preview_derivatives
WHEN OLD.status != 'RETIRED' AND NEW.status = 'RETIRED' AND OLD.attempt_id IS NOT NULL
BEGIN
  UPDATE gallery_admin_preview_attempts
  SET attempt_status = 'RETIRED', updated_at = NEW.updated_at
  WHERE photo_id = OLD.photo_id
    AND version = OLD.version
    AND attempt_id = OLD.attempt_id
    AND exact_object_key = OLD.object_key
    AND attempt_status = OLD.status;
  SELECT CASE WHEN changes() != 1
    THEN RAISE(ABORT, 'admin preview attempt history retirement mismatch') END;
END;

CREATE TRIGGER gallery_admin_preview_attempt_insert_guard
BEFORE INSERT ON gallery_admin_preview_attempts
WHEN NEW.attempt_status != 'PROCESSING'
  OR NOT EXISTS (
    SELECT 1 FROM gallery_admin_preview_derivatives
    WHERE photo_id = NEW.photo_id
      AND version = NEW.version
      AND attempt_id = NEW.attempt_id
      AND object_key = NEW.exact_object_key
      AND status = 'PROCESSING'
  )
BEGIN
  SELECT RAISE(ABORT, 'admin preview attempt must match the current claim');
END;

CREATE TRIGGER gallery_admin_preview_attempt_update_guard
BEFORE UPDATE ON gallery_admin_preview_attempts
WHEN NEW.photo_id != OLD.photo_id
  OR NEW.version != OLD.version
  OR NEW.attempt_id != OLD.attempt_id
  OR NEW.exact_object_key != OLD.exact_object_key
  OR NEW.created_at != OLD.created_at
  OR NEW.updated_at < OLD.updated_at
  OR OLD.attempt_status = 'RETIRED'
  OR NOT (
    (OLD.attempt_status = 'PROCESSING' AND NEW.attempt_status IN ('READY', 'FAILED')
      AND EXISTS (
        SELECT 1 FROM gallery_admin_preview_derivatives
        WHERE photo_id = OLD.photo_id AND version = OLD.version
          AND attempt_id = OLD.attempt_id AND object_key = OLD.exact_object_key
          AND status = NEW.attempt_status
      ))
    OR
    (OLD.attempt_status IN ('PROCESSING', 'READY', 'FAILED') AND NEW.attempt_status = 'RETIRED'
      AND EXISTS (
        SELECT 1 FROM gallery_admin_preview_derivatives
        WHERE photo_id = OLD.photo_id AND version = OLD.version
          AND attempt_id = OLD.attempt_id AND object_key = OLD.exact_object_key
          AND status = 'RETIRED'
      ))
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid admin preview attempt history transition');
END;

CREATE TRIGGER gallery_admin_preview_delete_disabled
BEFORE DELETE ON gallery_admin_preview_derivatives
BEGIN
  SELECT RAISE(ABORT, 'admin preview derivative deletion is not enabled');
END;

CREATE TRIGGER gallery_admin_preview_attempt_delete_disabled
BEFORE DELETE ON gallery_admin_preview_attempts
BEGIN
  SELECT RAISE(ABORT, 'admin preview attempt history deletion is not enabled');
END;
