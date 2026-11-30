-- LOCAL SQLITE PROTOTYPE ONLY. This is not a Gallery migration.
CREATE TABLE gallery_business_idempotency (
  operation TEXT NOT NULL
    CHECK (operation IN ('create-draft', 'upload-photo', 'finalize-submission')),
  scope_id TEXT NOT NULL,
  idempotency_key_digest TEXT NOT NULL
    CHECK (length(idempotency_key_digest) = 64
      AND idempotency_key_digest NOT GLOB '*[^0-9a-f]*'),
  request_hash TEXT NOT NULL
    CHECK (length(request_hash) = 64
      AND request_hash NOT GLOB '*[^0-9a-f]*'),
  status TEXT NOT NULL
    CHECK (status IN ('pending', 'recovery', 'quarantined', 'succeeded', 'failed')),
  resource_id TEXT NOT NULL CHECK (length(resource_id) BETWEEN 16 AND 128),
  response_json TEXT,
  token_key_version TEXT,
  token_expires_at TEXT,
  exact_object_key TEXT,
  reservation_id TEXT NOT NULL UNIQUE CHECK (length(reservation_id) BETWEEN 16 AND 128),
  lease_owner_id TEXT NOT NULL CHECK (length(lease_owner_id) BETWEEN 16 AND 128),
  lease_generation INTEGER NOT NULL CHECK (lease_generation >= 1),
  lease_expires_at TEXT,
  failure_kind TEXT
    CHECK (failure_kind IS NULL OR failure_kind IN (
      'business-failure', 'lease-expired', 'd1-ambiguous', 'r2-ambiguous'
    )),
  cleanup_eligible_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  expires_at TEXT NOT NULL,

  PRIMARY KEY (operation, scope_id, idempotency_key_digest),

  CHECK (
    (operation = 'create-draft' AND scope_id = 'fan-create-v1')
    OR
    (operation IN ('upload-photo', 'finalize-submission')
      AND length(scope_id) = 58
      AND substr(scope_id, 1, 22) = 'submission:submission_'
      AND substr(scope_id, 31, 1) = '-'
      AND substr(scope_id, 36, 1) = '-'
      AND substr(scope_id, 41, 1) = '-'
      AND substr(scope_id, 46, 1) = '-'
      AND length(replace(substr(scope_id, 23), '-', '')) = 32
      AND replace(substr(scope_id, 23), '-', '') NOT GLOB '*[^0-9a-f]*'
      AND substr(scope_id, 37, 1) BETWEEN '1' AND '5'
      AND substr(scope_id, 42, 1) IN ('8', '9', 'a', 'b'))
  ),

  CHECK (token_key_version IS NULL OR (
    length(token_key_version) BETWEEN 1 AND 32
    AND token_key_version NOT GLOB '*[^A-Za-z0-9_.:-]*'
  )),
  CHECK (
    (operation = 'create-draft'
      AND token_key_version IS NOT NULL
      AND token_expires_at IS NOT NULL)
    OR
    (operation IN ('upload-photo', 'finalize-submission')
      AND token_key_version IS NULL
      AND token_expires_at IS NULL)
  ),
  CHECK (exact_object_key IS NULL OR operation = 'upload-photo'),

  CHECK (response_json IS NULL OR (json_valid(response_json) AND json_type(response_json) = 'object')),
  CHECK (
    (status = 'pending'
      AND response_json IS NULL AND completed_at IS NULL
      AND lease_expires_at IS NOT NULL AND failure_kind IS NULL
      AND cleanup_eligible_at IS NULL)
    OR
    (status = 'recovery'
      AND response_json IS NULL AND completed_at IS NULL
      AND lease_expires_at IS NOT NULL AND failure_kind = 'lease-expired'
      AND cleanup_eligible_at IS NULL)
    OR
    (status = 'quarantined'
      AND response_json IS NULL AND completed_at IS NULL
      AND lease_expires_at IS NULL
      AND failure_kind IN ('d1-ambiguous', 'r2-ambiguous')
      AND cleanup_eligible_at IS NULL)
    OR
    (status = 'succeeded'
      AND response_json IS NOT NULL AND completed_at IS NOT NULL
      AND lease_expires_at IS NULL AND failure_kind IS NULL
      AND cleanup_eligible_at IS NULL)
    OR
    (status = 'failed'
      AND response_json IS NULL AND completed_at IS NOT NULL
      AND lease_expires_at IS NULL AND failure_kind = 'business-failure')
  ),

  CHECK (created_at GLOB '????-??-??T??:??:??.???Z' AND julianday(created_at) IS NOT NULL),
  CHECK (updated_at GLOB '????-??-??T??:??:??.???Z' AND julianday(updated_at) IS NOT NULL),
  CHECK (expires_at GLOB '????-??-??T??:??:??.???Z' AND julianday(expires_at) IS NOT NULL),
  CHECK (lease_expires_at IS NULL OR (
    lease_expires_at GLOB '????-??-??T??:??:??.???Z' AND julianday(lease_expires_at) IS NOT NULL
  )),
  CHECK (token_expires_at IS NULL OR (
    token_expires_at GLOB '????-??-??T??:??:??.???Z' AND julianday(token_expires_at) IS NOT NULL
  )),
  CHECK (completed_at IS NULL OR (
    completed_at GLOB '????-??-??T??:??:??.???Z' AND julianday(completed_at) IS NOT NULL
  )),
  CHECK (cleanup_eligible_at IS NULL OR (
    cleanup_eligible_at GLOB '????-??-??T??:??:??.???Z' AND julianday(cleanup_eligible_at) IS NOT NULL
  )),
  CHECK (expires_at > created_at),
  CHECK (token_expires_at IS NULL OR (token_expires_at > created_at AND expires_at >= token_expires_at)),
  CHECK (updated_at >= created_at)
);

CREATE INDEX idx_gallery_business_idempotency_expiry
  ON gallery_business_idempotency (expires_at, status);
CREATE INDEX idx_gallery_business_idempotency_pending_lease
  ON gallery_business_idempotency (lease_expires_at, operation, scope_id)
  WHERE status IN ('pending', 'recovery');
CREATE INDEX idx_gallery_business_idempotency_resource
  ON gallery_business_idempotency (operation, resource_id);
CREATE INDEX idx_gallery_business_idempotency_quarantine
  ON gallery_business_idempotency (status, updated_at)
  WHERE status = 'quarantined';

CREATE TRIGGER gallery_business_idempotency_identity_immutable
BEFORE UPDATE ON gallery_business_idempotency
WHEN NEW.operation != OLD.operation
  OR NEW.scope_id != OLD.scope_id
  OR NEW.idempotency_key_digest != OLD.idempotency_key_digest
  OR NEW.request_hash != OLD.request_hash
  OR NEW.resource_id != OLD.resource_id
  OR NEW.reservation_id != OLD.reservation_id
  OR NEW.token_key_version IS NOT OLD.token_key_version
  OR NEW.token_expires_at IS NOT OLD.token_expires_at
  OR NEW.created_at != OLD.created_at
  OR NEW.expires_at != OLD.expires_at
BEGIN
  SELECT RAISE(ABORT, 'immutable business idempotency identity');
END;

CREATE TRIGGER gallery_business_idempotency_terminal_immutable
BEFORE UPDATE ON gallery_business_idempotency
WHEN OLD.status IN ('succeeded', 'failed')
BEGIN
  SELECT RAISE(ABORT, 'terminal business idempotency row');
END;

CREATE TRIGGER gallery_business_idempotency_transition
BEFORE UPDATE OF status ON gallery_business_idempotency
WHEN NOT (
  (OLD.status = 'pending' AND NEW.status IN ('pending', 'recovery', 'quarantined', 'succeeded', 'failed'))
  OR (OLD.status = 'recovery' AND NEW.status IN ('recovery', 'quarantined', 'succeeded', 'failed'))
  OR (OLD.status = 'quarantined' AND NEW.status IN ('quarantined', 'failed'))
  OR OLD.status = NEW.status
)
BEGIN
  SELECT RAISE(ABORT, 'invalid business idempotency transition');
END;

CREATE TRIGGER gallery_business_idempotency_generation
BEFORE UPDATE ON gallery_business_idempotency
WHEN NEW.lease_generation != OLD.lease_generation
  AND NOT (
    OLD.status IN ('pending', 'recovery')
    AND NEW.status = 'recovery'
    AND NEW.lease_generation = OLD.lease_generation + 1
    AND NEW.lease_owner_id != OLD.lease_owner_id
    AND OLD.lease_expires_at IS NOT NULL
    AND OLD.lease_expires_at <= NEW.updated_at
    AND NEW.lease_expires_at > NEW.updated_at
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid lease generation takeover');
END;

CREATE TRIGGER gallery_business_idempotency_initial_generation
BEFORE INSERT ON gallery_business_idempotency
WHEN NEW.lease_generation != 1
BEGIN
  SELECT RAISE(ABORT, 'initial lease generation must be one');
END;

CREATE TRIGGER gallery_business_idempotency_initial_status
BEFORE INSERT ON gallery_business_idempotency
WHEN NEW.operation IN ('upload-photo', 'finalize-submission')
  AND NEW.status != 'pending'
BEGIN
  SELECT RAISE(ABORT, 'upload and finalize ledgers must start pending');
END;

CREATE TRIGGER gallery_business_idempotency_owner_change
BEFORE UPDATE OF lease_owner_id ON gallery_business_idempotency
WHEN NEW.lease_owner_id != OLD.lease_owner_id
  AND NEW.lease_generation = OLD.lease_generation
BEGIN
  SELECT RAISE(ABORT, 'lease owner change requires generation takeover');
END;

CREATE TRIGGER gallery_business_idempotency_object_key_assignment
BEFORE UPDATE OF exact_object_key ON gallery_business_idempotency
WHEN NEW.exact_object_key IS NOT OLD.exact_object_key
  AND NOT (
    OLD.operation = 'upload-photo'
    AND OLD.exact_object_key IS NULL
    AND NEW.status = 'succeeded'
  )
BEGIN
  SELECT RAISE(ABORT, 'object key may only be assigned to upload winner');
END;

CREATE TRIGGER gallery_business_idempotency_response_insert
BEFORE INSERT ON gallery_business_idempotency
WHEN NEW.response_json IS NOT NULL AND (
  (SELECT count(*) FROM json_each(NEW.response_json))
    != (SELECT count(DISTINCT key) FROM json_each(NEW.response_json))
  OR
  EXISTS (SELECT 1 FROM json_tree(NEW.response_json)
    WHERE key IS NOT NULL AND lower(key) IN ('uploadtoken', 'token', 'secret', 'credential'))
  OR (NEW.operation = 'create-draft' AND (
    (SELECT count(*) FROM json_each(NEW.response_json)) != 5
    OR EXISTS (SELECT 1 FROM json_each(NEW.response_json)
      WHERE key NOT IN ('submissionId', 'uploadTokenExpiresAt', 'draftExpiresAt', 'uploadMode', 'maxFileBytes'))
    OR json_type(NEW.response_json, '$.submissionId') IS NULL
    OR json_type(NEW.response_json, '$.submissionId') != 'text'
    OR json_extract(NEW.response_json, '$.submissionId') != NEW.resource_id
    OR json_type(NEW.response_json, '$.uploadTokenExpiresAt') IS NULL
    OR json_type(NEW.response_json, '$.uploadTokenExpiresAt') != 'text'
    OR json_type(NEW.response_json, '$.draftExpiresAt') IS NULL
    OR json_type(NEW.response_json, '$.draftExpiresAt') != 'text'
    OR json_extract(NEW.response_json, '$.uploadMode') != 'one-photo-per-request'
    OR json_type(NEW.response_json, '$.maxFileBytes') IS NULL
    OR json_type(NEW.response_json, '$.maxFileBytes') != 'integer'
  ))
  OR (NEW.operation = 'upload-photo' AND (
    (SELECT count(*) FROM json_each(NEW.response_json)) != 3
    OR EXISTS (SELECT 1 FROM json_each(NEW.response_json)
      WHERE key NOT IN ('photoId', 'status', 'receivedBytes'))
    OR json_type(NEW.response_json, '$.photoId') IS NULL
    OR json_type(NEW.response_json, '$.photoId') != 'text'
    OR json_extract(NEW.response_json, '$.photoId') != NEW.resource_id
    OR json_extract(NEW.response_json, '$.status') != 'uploading'
    OR json_type(NEW.response_json, '$.receivedBytes') IS NULL
    OR json_type(NEW.response_json, '$.receivedBytes') != 'integer'
    OR json_extract(NEW.response_json, '$.receivedBytes') < 1
  ))
  OR (NEW.operation = 'finalize-submission' AND (
    (SELECT count(*) FROM json_each(NEW.response_json)) != 3
    OR EXISTS (SELECT 1 FROM json_each(NEW.response_json)
      WHERE key NOT IN ('submissionId', 'status', 'acceptedPhotoIds'))
    OR json_type(NEW.response_json, '$.submissionId') IS NULL
    OR json_type(NEW.response_json, '$.submissionId') != 'text'
    OR json_extract(NEW.response_json, '$.submissionId') != NEW.resource_id
    OR json_extract(NEW.response_json, '$.status') != 'pending'
    OR json_type(NEW.response_json, '$.acceptedPhotoIds') IS NULL
    OR json_type(NEW.response_json, '$.acceptedPhotoIds') != 'array'
    OR EXISTS (SELECT 1 FROM json_each(NEW.response_json, '$.acceptedPhotoIds') item
      WHERE item.type != 'text'
        OR length(item.value) != 42
        OR substr(item.value, 1, 6) != 'photo_'
        OR substr(item.value, 15, 1) != '-'
        OR substr(item.value, 20, 1) != '-'
        OR substr(item.value, 25, 1) != '-'
        OR substr(item.value, 30, 1) != '-'
        OR replace(substr(item.value, 7), '-', '') GLOB '*[^0-9a-f]*'
        OR substr(item.value, 21, 1) NOT BETWEEN '1' AND '5'
        OR substr(item.value, 26, 1) NOT IN ('8', '9', 'a', 'b'))
    OR (SELECT count(*) FROM json_each(NEW.response_json, '$.acceptedPhotoIds'))
      != (SELECT count(DISTINCT value) FROM json_each(NEW.response_json, '$.acceptedPhotoIds'))
  ))
)
BEGIN
  SELECT RAISE(ABORT, 'invalid replay response schema');
END;

CREATE TRIGGER gallery_business_idempotency_response_update
BEFORE UPDATE OF response_json ON gallery_business_idempotency
WHEN NEW.response_json IS NOT NULL AND (
  (SELECT count(*) FROM json_each(NEW.response_json))
    != (SELECT count(DISTINCT key) FROM json_each(NEW.response_json))
  OR
  EXISTS (SELECT 1 FROM json_tree(NEW.response_json)
    WHERE key IS NOT NULL AND lower(key) IN ('uploadtoken', 'token', 'secret', 'credential'))
  OR (NEW.operation = 'create-draft' AND (
    (SELECT count(*) FROM json_each(NEW.response_json)) != 5
    OR EXISTS (SELECT 1 FROM json_each(NEW.response_json)
      WHERE key NOT IN ('submissionId', 'uploadTokenExpiresAt', 'draftExpiresAt', 'uploadMode', 'maxFileBytes'))
    OR json_type(NEW.response_json, '$.submissionId') IS NULL
    OR json_type(NEW.response_json, '$.submissionId') != 'text'
    OR json_extract(NEW.response_json, '$.submissionId') != NEW.resource_id
    OR json_type(NEW.response_json, '$.uploadTokenExpiresAt') IS NULL
    OR json_type(NEW.response_json, '$.uploadTokenExpiresAt') != 'text'
    OR json_type(NEW.response_json, '$.draftExpiresAt') IS NULL
    OR json_type(NEW.response_json, '$.draftExpiresAt') != 'text'
    OR json_extract(NEW.response_json, '$.uploadMode') != 'one-photo-per-request'
    OR json_type(NEW.response_json, '$.maxFileBytes') IS NULL
    OR json_type(NEW.response_json, '$.maxFileBytes') != 'integer'
  ))
  OR (NEW.operation = 'upload-photo' AND (
    (SELECT count(*) FROM json_each(NEW.response_json)) != 3
    OR EXISTS (SELECT 1 FROM json_each(NEW.response_json)
      WHERE key NOT IN ('photoId', 'status', 'receivedBytes'))
    OR json_type(NEW.response_json, '$.photoId') IS NULL
    OR json_type(NEW.response_json, '$.photoId') != 'text'
    OR json_extract(NEW.response_json, '$.photoId') != NEW.resource_id
    OR json_extract(NEW.response_json, '$.status') != 'uploading'
    OR json_type(NEW.response_json, '$.receivedBytes') IS NULL
    OR json_type(NEW.response_json, '$.receivedBytes') != 'integer'
    OR json_extract(NEW.response_json, '$.receivedBytes') < 1
  ))
  OR (NEW.operation = 'finalize-submission' AND (
    (SELECT count(*) FROM json_each(NEW.response_json)) != 3
    OR EXISTS (SELECT 1 FROM json_each(NEW.response_json)
      WHERE key NOT IN ('submissionId', 'status', 'acceptedPhotoIds'))
    OR json_type(NEW.response_json, '$.submissionId') IS NULL
    OR json_type(NEW.response_json, '$.submissionId') != 'text'
    OR json_extract(NEW.response_json, '$.submissionId') != NEW.resource_id
    OR json_extract(NEW.response_json, '$.status') != 'pending'
    OR json_type(NEW.response_json, '$.acceptedPhotoIds') IS NULL
    OR json_type(NEW.response_json, '$.acceptedPhotoIds') != 'array'
    OR EXISTS (SELECT 1 FROM json_each(NEW.response_json, '$.acceptedPhotoIds') item
      WHERE item.type != 'text'
        OR length(item.value) != 42
        OR substr(item.value, 1, 6) != 'photo_'
        OR substr(item.value, 15, 1) != '-'
        OR substr(item.value, 20, 1) != '-'
        OR substr(item.value, 25, 1) != '-'
        OR substr(item.value, 30, 1) != '-'
        OR replace(substr(item.value, 7), '-', '') GLOB '*[^0-9a-f]*'
        OR substr(item.value, 21, 1) NOT BETWEEN '1' AND '5'
        OR substr(item.value, 26, 1) NOT IN ('8', '9', 'a', 'b'))
    OR (SELECT count(*) FROM json_each(NEW.response_json, '$.acceptedPhotoIds'))
      != (SELECT count(DISTINCT value) FROM json_each(NEW.response_json, '$.acceptedPhotoIds'))
  ))
)
BEGIN
  SELECT RAISE(ABORT, 'invalid replay response schema');
END;

CREATE TABLE gallery_business_idempotency_attempts (
  operation TEXT NOT NULL CHECK (operation = 'upload-photo'),
  scope_id TEXT NOT NULL,
  idempotency_key_digest TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  attempt_id TEXT NOT NULL UNIQUE CHECK (length(attempt_id) BETWEEN 16 AND 128),
  lease_owner_id TEXT NOT NULL CHECK (length(lease_owner_id) BETWEEN 16 AND 128),
  exact_object_key TEXT NOT NULL UNIQUE CHECK (
    length(exact_object_key) BETWEEN 1 AND 1024
    AND instr(exact_object_key, '/g' || generation || '/') > 0
  ),
  attempt_status TEXT NOT NULL CHECK (attempt_status IN (
    'claimed', 'put-ambiguous', 'stored', 'winner', 'cleanup-eligible', 'cleanup-claimed', 'cleaned'
  )),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (operation, scope_id, idempotency_key_digest, generation),
  FOREIGN KEY (operation, scope_id, idempotency_key_digest)
    REFERENCES gallery_business_idempotency(operation, scope_id, idempotency_key_digest)
    ON DELETE RESTRICT,
  CHECK (created_at GLOB '????-??-??T??:??:??.???Z' AND julianday(created_at) IS NOT NULL),
  CHECK (updated_at GLOB '????-??-??T??:??:??.???Z' AND julianday(updated_at) IS NOT NULL),
  CHECK (updated_at >= created_at)
);

CREATE TRIGGER gallery_business_attempt_initial_status
BEFORE INSERT ON gallery_business_idempotency_attempts
WHEN NEW.attempt_status != 'claimed'
BEGIN
  SELECT RAISE(ABORT, 'upload attempt must start claimed');
END;

CREATE TRIGGER gallery_business_attempt_immutable
BEFORE UPDATE ON gallery_business_idempotency_attempts
WHEN NEW.operation != OLD.operation OR NEW.scope_id != OLD.scope_id
  OR NEW.idempotency_key_digest != OLD.idempotency_key_digest
  OR NEW.generation != OLD.generation OR NEW.attempt_id != OLD.attempt_id
  OR NEW.lease_owner_id != OLD.lease_owner_id
  OR NEW.exact_object_key != OLD.exact_object_key OR NEW.created_at != OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'immutable upload attempt');
END;

CREATE TRIGGER gallery_business_attempt_transition
BEFORE UPDATE OF attempt_status ON gallery_business_idempotency_attempts
WHEN NOT (
  (OLD.attempt_status = 'claimed' AND NEW.attempt_status IN ('claimed', 'put-ambiguous', 'stored', 'cleanup-eligible'))
  OR (OLD.attempt_status = 'put-ambiguous' AND NEW.attempt_status IN ('put-ambiguous', 'stored', 'cleanup-eligible'))
  OR (OLD.attempt_status = 'stored' AND NEW.attempt_status IN ('stored', 'winner', 'cleanup-eligible'))
  OR (OLD.attempt_status = 'cleanup-eligible' AND NEW.attempt_status IN ('cleanup-eligible', 'cleanup-claimed'))
  OR (OLD.attempt_status = 'cleanup-claimed' AND NEW.attempt_status IN ('cleanup-claimed', 'cleaned'))
  OR OLD.attempt_status = NEW.attempt_status
)
BEGIN
  SELECT RAISE(ABORT, 'invalid upload attempt transition');
END;

CREATE TRIGGER gallery_business_attempt_winner_guard
BEFORE UPDATE OF attempt_status ON gallery_business_idempotency_attempts
WHEN NEW.attempt_status = 'winner' AND NOT EXISTS (
  SELECT 1 FROM gallery_business_idempotency ledger
  WHERE ledger.operation = NEW.operation AND ledger.scope_id = NEW.scope_id
    AND ledger.idempotency_key_digest = NEW.idempotency_key_digest
    AND ledger.status IN ('pending', 'recovery')
    AND ledger.lease_generation = NEW.generation
    AND ledger.lease_owner_id = NEW.lease_owner_id
)
BEGIN
  SELECT RAISE(ABORT, 'stale upload attempt cannot win');
END;

CREATE TRIGGER gallery_business_upload_success_guard
BEFORE UPDATE OF status ON gallery_business_idempotency
WHEN NEW.operation = 'upload-photo' AND NEW.status = 'succeeded' AND NOT EXISTS (
  SELECT 1 FROM gallery_business_idempotency_attempts attempt
  WHERE attempt.operation = NEW.operation AND attempt.scope_id = NEW.scope_id
    AND attempt.idempotency_key_digest = NEW.idempotency_key_digest
    AND attempt.generation = NEW.lease_generation
    AND attempt.lease_owner_id = NEW.lease_owner_id
    AND attempt.attempt_status = 'winner'
    AND attempt.exact_object_key = NEW.exact_object_key
)
BEGIN
  SELECT RAISE(ABORT, 'upload success has no fenced winning attempt');
END;

CREATE TRIGGER gallery_business_finalize_success_guard
BEFORE UPDATE OF status ON gallery_business_idempotency
WHEN NEW.operation = 'finalize-submission' AND NEW.status = 'succeeded' AND NOT (
  EXISTS (
    SELECT 1 FROM gallery_submissions submission
    WHERE submission.id = NEW.resource_id
      AND submission.status = 'pending'
      AND submission.last_mutation_id = 'mutation-' || NEW.reservation_id
  )
  AND EXISTS (
    SELECT 1 FROM gallery_audit_log audit
    WHERE audit.actor_type = 'fan'
      AND audit.action = 'submission.finalized'
      AND audit.submission_id = NEW.resource_id
      AND audit.idempotency_key = 'biz.v1.finalize.' || NEW.idempotency_key_digest
  )
)
BEGIN
  SELECT RAISE(ABORT, 'finalize success has no guarded CAS marker');
END;

CREATE TABLE gallery_business_idempotency_cleanup (
  operation TEXT NOT NULL CHECK (operation = 'upload-photo'),
  scope_id TEXT NOT NULL,
  idempotency_key_digest TEXT NOT NULL,
  generation INTEGER NOT NULL,
  exact_object_key TEXT NOT NULL UNIQUE,
  cleanup_status TEXT NOT NULL CHECK (cleanup_status IN ('claimed', 'deleted', 'cancelled')),
  cleanup_generation INTEGER NOT NULL CHECK (cleanup_generation >= 1),
  cleanup_owner_id TEXT NOT NULL CHECK (length(cleanup_owner_id) BETWEEN 16 AND 128),
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  PRIMARY KEY (operation, scope_id, idempotency_key_digest, generation),
  FOREIGN KEY (operation, scope_id, idempotency_key_digest, generation)
    REFERENCES gallery_business_idempotency_attempts(operation, scope_id, idempotency_key_digest, generation)
    ON DELETE RESTRICT,
  CHECK (created_at GLOB '????-??-??T??:??:??.???Z' AND julianday(created_at) IS NOT NULL),
  CHECK (updated_at GLOB '????-??-??T??:??:??.???Z' AND julianday(updated_at) IS NOT NULL),
  CHECK (updated_at >= created_at),
  CHECK (lease_expires_at IS NULL OR (
    lease_expires_at GLOB '????-??-??T??:??:??.???Z' AND julianday(lease_expires_at) IS NOT NULL
  )),
  CHECK (completed_at IS NULL OR (
    completed_at GLOB '????-??-??T??:??:??.???Z' AND julianday(completed_at) IS NOT NULL
  )),
  CHECK (
    (cleanup_status = 'claimed' AND lease_expires_at IS NOT NULL AND completed_at IS NULL)
    OR (cleanup_status IN ('deleted', 'cancelled') AND lease_expires_at IS NULL AND completed_at IS NOT NULL)
  )
);

CREATE TRIGGER gallery_business_cleanup_eligible
BEFORE INSERT ON gallery_business_idempotency_cleanup
WHEN NOT EXISTS (
    SELECT 1 FROM gallery_business_idempotency ledger
    JOIN gallery_business_idempotency_attempts attempt
      ON attempt.operation = ledger.operation AND attempt.scope_id = ledger.scope_id
      AND attempt.idempotency_key_digest = ledger.idempotency_key_digest
    WHERE ledger.operation = NEW.operation AND ledger.scope_id = NEW.scope_id
      AND ledger.idempotency_key_digest = NEW.idempotency_key_digest
      AND ledger.status = 'failed' AND ledger.cleanup_eligible_at IS NOT NULL
      AND attempt.generation = NEW.generation
      AND attempt.attempt_status = 'cleanup-eligible'
      AND attempt.exact_object_key = NEW.exact_object_key
  )
  OR EXISTS (SELECT 1 FROM gallery_photos WHERE original_object_key = NEW.exact_object_key)
BEGIN
  SELECT RAISE(ABORT, 'object is not eligible for cleanup');
END;

CREATE TRIGGER gallery_business_cleanup_initial_generation
BEFORE INSERT ON gallery_business_idempotency_cleanup
WHEN NEW.cleanup_generation != 1
BEGIN
  SELECT RAISE(ABORT, 'initial cleanup generation must be one');
END;

CREATE TRIGGER gallery_business_cleanup_initial_status
BEFORE INSERT ON gallery_business_idempotency_cleanup
WHEN NEW.cleanup_status != 'claimed'
BEGIN
  SELECT RAISE(ABORT, 'cleanup must start claimed');
END;

CREATE TRIGGER gallery_business_cleanup_generation
BEFORE UPDATE OF cleanup_generation ON gallery_business_idempotency_cleanup
WHEN NEW.cleanup_generation != OLD.cleanup_generation
  AND NOT (
    OLD.cleanup_status = 'claimed'
    AND NEW.cleanup_status = 'claimed'
    AND NEW.cleanup_generation = OLD.cleanup_generation + 1
    AND NEW.cleanup_owner_id != OLD.cleanup_owner_id
    AND OLD.lease_expires_at IS NOT NULL
    AND OLD.lease_expires_at <= NEW.updated_at
    AND NEW.lease_expires_at > NEW.updated_at
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid cleanup generation takeover');
END;

-- SQLite cannot authenticate the worker issuing an UPDATE. A real Repository
-- completion statement must include both cleanup_generation and
-- cleanup_owner_id in its WHERE clause and treat zero changed rows as stale.

CREATE TRIGGER gallery_business_cleanup_owner_change
BEFORE UPDATE OF cleanup_owner_id ON gallery_business_idempotency_cleanup
WHEN NEW.cleanup_owner_id != OLD.cleanup_owner_id
  AND NEW.cleanup_generation = OLD.cleanup_generation
BEGIN
  SELECT RAISE(ABORT, 'cleanup owner change requires generation takeover');
END;

CREATE TRIGGER gallery_business_cleanup_transition
BEFORE UPDATE OF cleanup_status ON gallery_business_idempotency_cleanup
WHEN NOT (
  (OLD.cleanup_status = 'claimed' AND NEW.cleanup_status IN ('claimed', 'deleted', 'cancelled'))
  OR OLD.cleanup_status = NEW.cleanup_status
)
BEGIN
  SELECT RAISE(ABORT, 'invalid cleanup transition');
END;

CREATE TRIGGER gallery_business_cleanup_terminal
BEFORE UPDATE ON gallery_business_idempotency_cleanup
WHEN OLD.cleanup_status IN ('deleted', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'terminal cleanup row');
END;

CREATE TRIGGER gallery_business_cleanup_immutable
BEFORE UPDATE ON gallery_business_idempotency_cleanup
WHEN NEW.operation != OLD.operation OR NEW.scope_id != OLD.scope_id
  OR NEW.idempotency_key_digest != OLD.idempotency_key_digest
  OR NEW.generation != OLD.generation OR NEW.exact_object_key != OLD.exact_object_key
  OR NEW.created_at != OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'immutable cleanup ownership');
END;

CREATE TRIGGER gallery_business_cleanup_blocks_photo
BEFORE INSERT ON gallery_photos
WHEN EXISTS (
  SELECT 1 FROM gallery_business_idempotency_cleanup cleanup
  WHERE cleanup.exact_object_key = NEW.original_object_key
    AND cleanup.cleanup_status IN ('claimed', 'deleted')
)
BEGIN
  SELECT RAISE(ABORT, 'object is owned by cleanup');
END;

CREATE TRIGGER gallery_business_cleanup_blocks_photo_update
BEFORE UPDATE OF original_object_key ON gallery_photos
WHEN EXISTS (
  SELECT 1 FROM gallery_business_idempotency_cleanup cleanup
  WHERE cleanup.exact_object_key = NEW.original_object_key
    AND cleanup.cleanup_status IN ('claimed', 'deleted')
)
BEGIN
  SELECT RAISE(ABORT, 'object is owned by cleanup');
END;
