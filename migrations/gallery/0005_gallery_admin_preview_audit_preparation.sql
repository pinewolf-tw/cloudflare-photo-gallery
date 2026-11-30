-- Gallery Admin Preview atomic audit schema preparation.
-- Legacy mutation SQL remains compatible; audit enforcement is deferred.

ALTER TABLE gallery_admin_preview_derivatives ADD COLUMN last_audit_event_id TEXT
  CHECK (last_audit_event_id IS NULL OR (
    length(last_audit_event_id) = 42
    AND substr(last_audit_event_id, 1, 6) = 'audit_'
    AND substr(last_audit_event_id, 15, 1) = '-'
    AND substr(last_audit_event_id, 20, 1) = '-'
    AND substr(last_audit_event_id, 21, 1) = '4'
    AND substr(last_audit_event_id, 25, 1) = '-'
    AND substr(last_audit_event_id, 26, 1) IN ('8', '9', 'a', 'b')
    AND substr(last_audit_event_id, 30, 1) = '-'
    AND length(replace(substr(last_audit_event_id, 7), '-', '')) = 32
    AND replace(substr(last_audit_event_id, 7), '-', '') NOT GLOB '*[^0-9a-f]*'
  ));
ALTER TABLE gallery_admin_preview_derivatives ADD COLUMN last_actor_type TEXT
  CHECK (last_actor_type IS NULL OR last_actor_type IN ('admin', 'system'));
ALTER TABLE gallery_admin_preview_derivatives ADD COLUMN last_actor_id TEXT;
ALTER TABLE gallery_admin_preview_derivatives ADD COLUMN last_request_id TEXT
  CHECK (last_request_id IS NULL OR (
    length(last_request_id) BETWEEN 16 AND 128
    AND substr(last_request_id, 1, 1) GLOB '[A-Za-z0-9]'
    AND last_request_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ));
ALTER TABLE gallery_admin_preview_derivatives ADD COLUMN last_audit_action TEXT
  CHECK (last_audit_action IS NULL OR last_audit_action IN (
    'preview.initialized',
    'preview.processing_claimed',
    'preview.processing_failed',
    'preview.ready',
    'preview.retired'
  ));
ALTER TABLE gallery_admin_preview_derivatives ADD COLUMN last_mutation_id TEXT
  CHECK (last_mutation_id IS NULL OR (
    length(last_mutation_id) = 45
    AND substr(last_mutation_id, 1, 9) = 'mutation_'
    AND substr(last_mutation_id, 18, 1) = '-'
    AND substr(last_mutation_id, 23, 1) = '-'
    AND substr(last_mutation_id, 24, 1) = '4'
    AND substr(last_mutation_id, 28, 1) = '-'
    AND substr(last_mutation_id, 29, 1) IN ('8', '9', 'a', 'b')
    AND substr(last_mutation_id, 33, 1) = '-'
    AND length(replace(substr(last_mutation_id, 10), '-', '')) = 32
    AND replace(substr(last_mutation_id, 10), '-', '') NOT GLOB '*[^0-9a-f]*'
  ));

CREATE UNIQUE INDEX idx_gallery_admin_preview_audit_mutation_id
  ON gallery_audit_log (idempotency_key)
  WHERE action IN (
    'preview.initialized',
    'preview.processing_claimed',
    'preview.processing_failed',
    'preview.ready',
    'preview.retired'
  );

CREATE TRIGGER gallery_admin_preview_audit_insert_guard
BEFORE INSERT ON gallery_admin_preview_derivatives
WHEN NOT (
  (NEW.last_audit_event_id IS NULL
    AND NEW.last_actor_type IS NULL
    AND NEW.last_actor_id IS NULL
    AND NEW.last_request_id IS NULL
    AND NEW.last_audit_action IS NULL
    AND NEW.last_mutation_id IS NULL)
  OR
  (NEW.last_audit_event_id IS NOT NULL
    AND NEW.last_actor_type = 'system'
    AND NEW.last_actor_id IS NULL
    AND NEW.last_request_id IS NOT NULL
    AND NEW.last_audit_action = 'preview.initialized'
    AND NEW.last_mutation_id IS NOT NULL
    AND NEW.status = 'PENDING'
    AND NEW.version = 1
    AND NEW.revision = 0
    AND NEW.attempt_id IS NULL)
)
BEGIN
  SELECT RAISE(ABORT, 'invalid admin preview audit fencing');
END;

CREATE TRIGGER gallery_admin_preview_audit_update_guard
BEFORE UPDATE ON gallery_admin_preview_derivatives
WHEN NOT (
  (NEW.last_audit_event_id IS OLD.last_audit_event_id
    AND NEW.last_actor_type IS OLD.last_actor_type
    AND NEW.last_actor_id IS OLD.last_actor_id
    AND NEW.last_request_id IS OLD.last_request_id
    AND NEW.last_audit_action IS OLD.last_audit_action
    AND NEW.last_mutation_id IS OLD.last_mutation_id)
  OR
  (NEW.last_audit_event_id IS NOT NULL
    AND NEW.last_audit_event_id IS NOT OLD.last_audit_event_id
    AND NEW.last_actor_type IS NOT NULL
    AND NEW.last_request_id IS NOT NULL
    AND NEW.last_audit_action IS NOT NULL
    AND NEW.last_mutation_id IS NOT NULL
    AND NEW.last_mutation_id IS NOT OLD.last_mutation_id
    AND ((NEW.last_actor_type = 'system' AND NEW.last_actor_id IS NULL)
      OR (NEW.last_actor_type = 'admin'
        AND NEW.last_actor_id IS NOT NULL
        AND length(NEW.last_actor_id) BETWEEN 3 AND 254
        AND NEW.last_actor_id = lower(trim(NEW.last_actor_id))
        AND instr(NEW.last_actor_id, ' ') = 0
        AND instr(NEW.last_actor_id, '@') BETWEEN 2 AND length(NEW.last_actor_id) - 1
        AND instr(substr(NEW.last_actor_id, instr(NEW.last_actor_id, '@') + 1), '@') = 0))
    AND (
      (OLD.status = 'PENDING' AND NEW.status = 'PROCESSING'
        AND NEW.last_audit_action = 'preview.processing_claimed')
      OR
      (OLD.status = 'PROCESSING' AND NEW.status = 'FAILED'
        AND NEW.last_audit_action = 'preview.processing_failed'
        AND NEW.last_actor_type = 'system')
      OR
      (OLD.status = 'PROCESSING' AND NEW.status = 'READY'
        AND NEW.last_audit_action = 'preview.ready'
        AND NEW.last_actor_type = 'system')
      OR
      (OLD.status != 'RETIRED' AND NEW.status = 'RETIRED'
        AND NEW.last_audit_action = 'preview.retired')
    )
    AND (NEW.last_audit_action = 'preview.retired' OR NEW.last_actor_type = 'system')
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid admin preview audit fencing');
END;

CREATE TRIGGER gallery_admin_preview_audit_record_initialization
AFTER INSERT ON gallery_admin_preview_derivatives
WHEN NEW.last_audit_event_id IS NOT NULL
BEGIN
  INSERT INTO gallery_audit_log (
    id, actor_type, actor_id, action, submission_id, photo_id,
    request_id, idempotency_key, details_json, created_at
  ) VALUES (
    NEW.last_audit_event_id, NEW.last_actor_type, NEW.last_actor_id,
    NEW.last_audit_action, NULL, NEW.photo_id, NEW.last_request_id,
    NEW.last_mutation_id,
    json_object(
      'attemptId', NULL,
      'beforeStatus', NULL,
      'afterStatus', NEW.status,
      'version', NEW.version,
      'revision', NEW.revision,
      'mutationId', NEW.last_mutation_id
    ),
    NEW.updated_at
  );
END;

CREATE TRIGGER gallery_admin_preview_audit_record_transition
AFTER UPDATE ON gallery_admin_preview_derivatives
WHEN NEW.last_audit_event_id IS NOT OLD.last_audit_event_id
  AND NEW.last_mutation_id IS NOT OLD.last_mutation_id
BEGIN
  INSERT INTO gallery_audit_log (
    id, actor_type, actor_id, action, submission_id, photo_id,
    request_id, idempotency_key, details_json, created_at
  ) VALUES (
    NEW.last_audit_event_id, NEW.last_actor_type, NEW.last_actor_id,
    NEW.last_audit_action, NULL, NEW.photo_id, NEW.last_request_id,
    NEW.last_mutation_id,
    json_object(
      'attemptId', NEW.attempt_id,
      'beforeStatus', OLD.status,
      'afterStatus', NEW.status,
      'version', NEW.version,
      'revision', NEW.revision,
      'mutationId', NEW.last_mutation_id
    ),
    NEW.updated_at
  );
END;
