-- Gallery Preview immutable claim-source identity extension.
-- This migration must be applied atomically by the migration runner.

CREATE TABLE gallery_admin_preview_0004_guard (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1)
);

INSERT INTO gallery_admin_preview_0004_guard (singleton)
SELECT CASE
  WHEN EXISTS (SELECT 1 FROM gallery_admin_preview_attempts) THEN 0
  WHEN EXISTS (
    SELECT 1
    FROM gallery_admin_preview_derivatives
    WHERE NOT (
      (status = 'PENDING'
        AND version = 1 AND revision = 0
        AND attempt_id IS NULL AND object_key IS NULL
        AND source_sha256 IS NULL AND mime_type IS NULL AND byte_length IS NULL
        AND width IS NULL AND height IS NULL AND error_code IS NULL AND completed_at IS NULL)
      OR
      (status = 'RETIRED'
        AND version = 1 AND revision = 1
        AND attempt_id IS NULL AND object_key IS NULL
        AND source_sha256 IS NULL AND mime_type IS NULL AND byte_length IS NULL
        AND width IS NULL AND height IS NULL AND error_code IS NULL AND completed_at IS NULL)
    )
  ) THEN 0
  ELSE 1
END;

ALTER TABLE gallery_admin_preview_derivatives
  ADD COLUMN claimed_source_sha256 TEXT
  CHECK (claimed_source_sha256 IS NULL OR (
    length(claimed_source_sha256) = 64
    AND claimed_source_sha256 NOT GLOB '*[^0-9a-f]*'
  ));

ALTER TABLE gallery_admin_preview_attempts
  ADD COLUMN claimed_source_sha256 TEXT
  CHECK (claimed_source_sha256 IS NULL OR (
    length(claimed_source_sha256) = 64
    AND claimed_source_sha256 NOT GLOB '*[^0-9a-f]*'
  ));

CREATE TRIGGER gallery_admin_preview_claimed_source_insert_guard
BEFORE INSERT ON gallery_admin_preview_derivatives
WHEN NEW.claimed_source_sha256 IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'admin preview pending row cannot have claimed source identity');
END;

CREATE TRIGGER gallery_admin_preview_claimed_source_transition_guard
BEFORE UPDATE ON gallery_admin_preview_derivatives
WHEN
  (OLD.status = 'PENDING' AND NEW.status = 'PROCESSING' AND (
    OLD.claimed_source_sha256 IS NOT NULL
    OR NEW.claimed_source_sha256 IS NULL
    OR NEW.claimed_source_sha256 IS NOT (
      SELECT original_sha256 FROM gallery_photos WHERE id = OLD.photo_id
    )
  ))
  OR
  (NOT (OLD.status = 'PENDING' AND NEW.status = 'PROCESSING')
    AND NEW.claimed_source_sha256 IS NOT OLD.claimed_source_sha256)
  OR
  (NEW.status = 'PENDING' AND NEW.claimed_source_sha256 IS NOT NULL)
  OR
  (NEW.status IN ('PROCESSING', 'READY', 'FAILED')
    AND NEW.claimed_source_sha256 IS NULL)
  OR
  (NEW.status = 'RETIRED' AND (
    (NEW.attempt_id IS NULL AND NEW.claimed_source_sha256 IS NOT NULL)
    OR (NEW.attempt_id IS NOT NULL AND NEW.claimed_source_sha256 IS NULL)
  ))
  OR
  (NEW.status = 'READY' AND NEW.source_sha256 IS NOT NEW.claimed_source_sha256)
BEGIN
  SELECT RAISE(ABORT, 'invalid admin preview claimed source transition');
END;

CREATE TRIGGER gallery_admin_preview_attempt_claimed_source_insert_guard
BEFORE INSERT ON gallery_admin_preview_attempts
WHEN NEW.claimed_source_sha256 IS NULL
  OR NEW.claimed_source_sha256 IS NOT (
    SELECT claimed_source_sha256
    FROM gallery_admin_preview_derivatives
    WHERE photo_id = NEW.photo_id
      AND version = NEW.version
      AND attempt_id = NEW.attempt_id
      AND object_key = NEW.exact_object_key
      AND status = 'PROCESSING'
  )
BEGIN
  SELECT RAISE(ABORT, 'admin preview attempt claimed source mismatch');
END;

CREATE TRIGGER gallery_admin_preview_attempt_claimed_source_update_guard
BEFORE UPDATE ON gallery_admin_preview_attempts
WHEN NEW.claimed_source_sha256 IS NOT OLD.claimed_source_sha256
  OR NEW.claimed_source_sha256 IS NOT (
    SELECT claimed_source_sha256
    FROM gallery_admin_preview_derivatives
    WHERE photo_id = NEW.photo_id
      AND version = NEW.version
      AND attempt_id = NEW.attempt_id
      AND object_key = NEW.exact_object_key
  )
  OR (NEW.attempt_status = 'READY'
    AND NEW.source_sha256 IS NOT NEW.claimed_source_sha256)
  OR (NEW.attempt_status IN ('FAILED', 'RETIRED')
    AND NEW.source_sha256 IS NOT OLD.source_sha256)
BEGIN
  SELECT RAISE(ABORT, 'invalid admin preview attempt claimed source transition');
END;

DROP TRIGGER gallery_admin_preview_attempt_record_claim;

CREATE TRIGGER gallery_admin_preview_attempt_record_claim
AFTER UPDATE ON gallery_admin_preview_derivatives
WHEN OLD.status = 'PENDING' AND NEW.status = 'PROCESSING'
BEGIN
  INSERT INTO gallery_admin_preview_attempts (
    photo_id, version, attempt_id, exact_object_key, attempt_status,
    source_sha256, put_outcome, created_at, updated_at, completed_at,
    claimed_source_sha256
  ) VALUES (
    NEW.photo_id, NEW.version, NEW.attempt_id, NEW.object_key, 'PROCESSING',
    NULL, 'UNKNOWN', NEW.updated_at, NEW.updated_at, NULL,
    NEW.claimed_source_sha256
  );
END;

DROP TABLE gallery_admin_preview_0004_guard;
