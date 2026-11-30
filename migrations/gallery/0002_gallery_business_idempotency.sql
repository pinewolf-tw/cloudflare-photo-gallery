-- Gallery Preview business-idempotency schema foundation.
-- Business transaction guards and D1/R2 workflows are intentionally deferred.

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
    CHECK (status IN ('PENDING', 'RECOVERY', 'QUARANTINED', 'SUCCEEDED', 'FAILED')),
  resource_id TEXT CHECK (resource_id IS NULL OR length(resource_id) BETWEEN 16 AND 128),
  mutation_id TEXT CHECK (mutation_id IS NULL OR length(mutation_id) BETWEEN 16 AND 128),
  audit_id TEXT REFERENCES gallery_audit_log(id) ON DELETE RESTRICT,
  token_key_version TEXT,
  token_expires_at TEXT,
  winner_generation INTEGER CHECK (winner_generation IS NULL OR winner_generation >= 1),
  winner_object_key TEXT,
  failure_kind TEXT CHECK (failure_kind IS NULL OR failure_kind IN (
    'BUSINESS_FAILURE', 'LEASE_EXPIRED', 'D1_AMBIGUOUS', 'R2_AMBIGUOUS'
  )),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  expires_at TEXT NOT NULL,
  clock_floor_at TEXT NOT NULL,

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
  CHECK (winner_object_key IS NULL OR length(winner_object_key) BETWEEN 1 AND 1024),
  CHECK (
    (operation = 'create-draft'
      AND status = 'SUCCEEDED'
      AND resource_id IS NOT NULL
      AND mutation_id IS NOT NULL AND audit_id IS NOT NULL
      AND token_key_version IS NOT NULL AND token_expires_at IS NOT NULL
      AND winner_generation IS NULL AND winner_object_key IS NULL
      AND failure_kind IS NULL AND completed_at IS NOT NULL)
    OR
    (operation = 'upload-photo'
      AND token_key_version IS NULL AND token_expires_at IS NULL
      AND (
        (status = 'PENDING'
          AND resource_id IS NULL
          AND mutation_id IS NULL AND audit_id IS NULL
          AND winner_generation IS NULL AND winner_object_key IS NULL
          AND failure_kind IS NULL AND completed_at IS NULL)
        OR
        (status = 'RECOVERY'
          AND resource_id IS NULL
          AND mutation_id IS NULL AND audit_id IS NULL
          AND winner_generation IS NULL AND winner_object_key IS NULL
          AND failure_kind IS NOT NULL AND failure_kind = 'LEASE_EXPIRED'
          AND completed_at IS NULL)
        OR
        (status = 'QUARANTINED'
          AND resource_id IS NULL
          AND mutation_id IS NULL AND audit_id IS NULL
          AND winner_generation IS NULL AND winner_object_key IS NULL
          AND failure_kind IS NOT NULL
          AND failure_kind IN ('D1_AMBIGUOUS', 'R2_AMBIGUOUS')
          AND completed_at IS NULL)
        OR
        (status = 'SUCCEEDED'
          AND resource_id IS NOT NULL
          AND mutation_id IS NOT NULL AND audit_id IS NOT NULL
          AND winner_generation IS NOT NULL AND winner_object_key IS NOT NULL
          AND failure_kind IS NULL AND completed_at IS NOT NULL)
        OR
        (status = 'FAILED'
          AND resource_id IS NULL
          AND mutation_id IS NULL AND audit_id IS NULL
          AND winner_generation IS NULL AND winner_object_key IS NULL
          AND failure_kind IS NOT NULL AND failure_kind = 'BUSINESS_FAILURE'
          AND completed_at IS NOT NULL)
      ))
    OR
    (operation = 'finalize-submission'
      AND status = 'SUCCEEDED'
      AND resource_id IS NOT NULL
      AND mutation_id IS NOT NULL AND audit_id IS NOT NULL
      AND token_key_version IS NULL AND token_expires_at IS NULL
      AND winner_generation IS NULL AND winner_object_key IS NULL
      AND failure_kind IS NULL AND completed_at IS NOT NULL)
  ),
  CHECK (length(created_at) = 24
    AND created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 days') IS created_at),
  CHECK (length(updated_at) = 24
    AND updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0 days') IS updated_at),
  CHECK (length(expires_at) = 24
    AND expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', expires_at, '+0 days') IS expires_at),
  CHECK (length(clock_floor_at) = 24
    AND clock_floor_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', clock_floor_at, '+0 days') IS clock_floor_at),
  CHECK (completed_at IS NULL OR (
    length(completed_at) = 24
      AND completed_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
      AND strftime('%Y-%m-%dT%H:%M:%fZ', completed_at, '+0 days') IS completed_at
  )),
  CHECK (token_expires_at IS NULL OR (
    length(token_expires_at) = 24
      AND token_expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
      AND strftime('%Y-%m-%dT%H:%M:%fZ', token_expires_at, '+0 days') IS token_expires_at
  )),
  CHECK (updated_at >= created_at AND expires_at > created_at AND clock_floor_at >= created_at),
  CHECK (completed_at IS NULL OR completed_at >= created_at),
  CHECK (token_expires_at IS NULL OR (token_expires_at > created_at AND expires_at >= token_expires_at))
);

CREATE UNIQUE INDEX idx_gallery_business_idempotency_mutation
  ON gallery_business_idempotency (mutation_id) WHERE mutation_id IS NOT NULL;
CREATE UNIQUE INDEX idx_gallery_business_idempotency_audit
  ON gallery_business_idempotency (audit_id) WHERE audit_id IS NOT NULL;
CREATE INDEX idx_gallery_business_idempotency_expiry
  ON gallery_business_idempotency (expires_at, status);
CREATE INDEX idx_gallery_business_idempotency_resource
  ON gallery_business_idempotency (operation, resource_id);
CREATE INDEX idx_gallery_business_idempotency_recovery
  ON gallery_business_idempotency (status, updated_at)
  WHERE status IN ('RECOVERY', 'QUARANTINED');

CREATE TRIGGER gallery_business_idempotency_identity_immutable
BEFORE UPDATE ON gallery_business_idempotency
WHEN NEW.operation != OLD.operation
  OR NEW.scope_id != OLD.scope_id
  OR NEW.idempotency_key_digest != OLD.idempotency_key_digest
  OR NEW.request_hash != OLD.request_hash
  OR NEW.token_key_version IS NOT OLD.token_key_version
  OR NEW.token_expires_at IS NOT OLD.token_expires_at
  OR NEW.created_at != OLD.created_at
  OR NEW.expires_at != OLD.expires_at
BEGIN
  SELECT RAISE(ABORT, 'immutable business idempotency identity');
END;

CREATE TRIGGER gallery_business_idempotency_terminal_immutable
BEFORE UPDATE ON gallery_business_idempotency
WHEN OLD.status IN ('SUCCEEDED', 'FAILED')
BEGIN
  SELECT RAISE(ABORT, 'terminal business idempotency row');
END;

-- Ledger rows preserve business-idempotency conflict history. Retention and
-- purge require a separately reviewed future design; no deletion is allowed.
CREATE TRIGGER gallery_business_idempotency_delete_disabled
BEFORE DELETE ON gallery_business_idempotency
BEGIN
  SELECT RAISE(ABORT, 'business idempotency ledger deletion is not enabled');
END;

CREATE TABLE gallery_business_idempotency_attempts (
  operation TEXT NOT NULL CHECK (operation = 'upload-photo'),
  scope_id TEXT NOT NULL,
  idempotency_key_digest TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  attempt_id TEXT NOT NULL UNIQUE CHECK (length(attempt_id) BETWEEN 16 AND 128),
  submission_id TEXT NOT NULL,
  owner_id TEXT NOT NULL CHECK (length(owner_id) BETWEEN 16 AND 128),
  lease_expires_at TEXT NOT NULL,
  exact_object_key TEXT NOT NULL UNIQUE CHECK (length(exact_object_key) BETWEEN 1 AND 1024),
  put_outcome TEXT NOT NULL CHECK (put_outcome IN ('NONE', 'STORED', 'FAILED', 'AMBIGUOUS')),
  attempt_status TEXT NOT NULL CHECK (attempt_status IN (
    'CLAIMED', 'QUARANTINED', 'WINNER', 'CLEANUP_ELIGIBLE', 'CLEANED'
  )),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,

  PRIMARY KEY (operation, scope_id, idempotency_key_digest, generation),
  FOREIGN KEY (operation, scope_id, idempotency_key_digest)
    REFERENCES gallery_business_idempotency(operation, scope_id, idempotency_key_digest)
    ON DELETE RESTRICT,
  FOREIGN KEY (submission_id) REFERENCES gallery_submissions(id) ON DELETE RESTRICT,

  CHECK (scope_id = 'submission:' || submission_id),
  CHECK (
    (attempt_status = 'CLAIMED' AND put_outcome IN ('NONE', 'STORED', 'FAILED'))
    OR (attempt_status = 'QUARANTINED' AND put_outcome = 'AMBIGUOUS')
    OR (attempt_status = 'WINNER' AND put_outcome = 'STORED')
    OR (attempt_status IN ('CLEANUP_ELIGIBLE', 'CLEANED') AND put_outcome = 'FAILED')
  ),
  CHECK (length(lease_expires_at) = 24
    AND lease_expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', lease_expires_at, '+0 days') IS lease_expires_at),
  CHECK (length(created_at) = 24
    AND created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 days') IS created_at),
  CHECK (length(updated_at) = 24
    AND updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0 days') IS updated_at),
  CHECK (lease_expires_at > created_at AND updated_at >= created_at)
);

CREATE UNIQUE INDEX idx_gallery_business_attempt_identity_key
  ON gallery_business_idempotency_attempts (
    operation, scope_id, idempotency_key_digest, generation, exact_object_key
  );
CREATE INDEX idx_gallery_business_attempt_submission
  ON gallery_business_idempotency_attempts (submission_id, attempt_status);
CREATE INDEX idx_gallery_business_attempt_lease
  ON gallery_business_idempotency_attempts (lease_expires_at, attempt_status);

CREATE TRIGGER gallery_business_attempt_identity_immutable
BEFORE UPDATE ON gallery_business_idempotency_attempts
WHEN NEW.operation != OLD.operation
  OR NEW.scope_id != OLD.scope_id
  OR NEW.idempotency_key_digest != OLD.idempotency_key_digest
  OR NEW.generation != OLD.generation
  OR NEW.attempt_id != OLD.attempt_id
  OR NEW.submission_id != OLD.submission_id
  OR NEW.owner_id != OLD.owner_id
  OR NEW.lease_expires_at != OLD.lease_expires_at
  OR NEW.exact_object_key != OLD.exact_object_key
  OR NEW.created_at != OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'immutable upload attempt identity');
END;

CREATE TRIGGER gallery_business_attempt_terminal_immutable
BEFORE UPDATE ON gallery_business_idempotency_attempts
WHEN OLD.attempt_status IN ('QUARANTINED', 'WINNER', 'CLEANED')
BEGIN
  SELECT RAISE(ABORT, 'terminal upload attempt');
END;

-- Attempt rows preserve every historical generation and exact R2 object key.
-- No deletion or key reuse is allowed until a reviewed purge design exists.
CREATE TRIGGER gallery_business_attempt_delete_disabled
BEFORE DELETE ON gallery_business_idempotency_attempts
BEGIN
  SELECT RAISE(ABORT, 'upload attempt deletion is not enabled');
END;

CREATE TABLE gallery_business_idempotency_cleanup (
  operation TEXT NOT NULL CHECK (operation = 'upload-photo'),
  scope_id TEXT NOT NULL,
  idempotency_key_digest TEXT NOT NULL,
  attempt_generation INTEGER NOT NULL CHECK (attempt_generation >= 1),
  exact_object_key TEXT NOT NULL UNIQUE CHECK (length(exact_object_key) BETWEEN 1 AND 1024),
  cleanup_status TEXT NOT NULL CHECK (cleanup_status IN (
    'CLAIMED', 'RECOVERY', 'QUARANTINED', 'COMPLETED', 'CANCELLED'
  )),
  cleanup_owner_id TEXT NOT NULL CHECK (length(cleanup_owner_id) BETWEEN 16 AND 128),
  cleanup_generation INTEGER NOT NULL CHECK (cleanup_generation >= 1),
  lease_expires_at TEXT,
  delete_authorized_at TEXT,
  delete_authorized_owner_id TEXT,
  delete_authorized_generation INTEGER,
  failure_kind TEXT CHECK (failure_kind IS NULL OR failure_kind IN (
    'D1_AMBIGUOUS', 'R2_AMBIGUOUS', 'BUSINESS_FAILURE'
  )),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  clock_floor_at TEXT NOT NULL,

  PRIMARY KEY (operation, scope_id, idempotency_key_digest, attempt_generation),
  FOREIGN KEY (operation, scope_id, idempotency_key_digest, attempt_generation, exact_object_key)
    REFERENCES gallery_business_idempotency_attempts(
      operation, scope_id, idempotency_key_digest, generation, exact_object_key
    ) ON DELETE RESTRICT,

  CHECK (
    (delete_authorized_at IS NULL
      AND delete_authorized_owner_id IS NULL
      AND delete_authorized_generation IS NULL)
    OR
    (delete_authorized_at IS NOT NULL
      AND delete_authorized_owner_id IS NOT NULL
      AND delete_authorized_generation IS NOT NULL
      AND cleanup_status = 'CLAIMED'
      AND delete_authorized_owner_id = cleanup_owner_id
      AND delete_authorized_generation = cleanup_generation)
  ),
  CHECK (
    (cleanup_status = 'CLAIMED'
      AND lease_expires_at IS NOT NULL AND completed_at IS NULL AND failure_kind IS NULL)
    OR
    (cleanup_status IN ('RECOVERY', 'QUARANTINED')
      AND completed_at IS NULL
      AND failure_kind IS NOT NULL
      AND failure_kind IN ('D1_AMBIGUOUS', 'R2_AMBIGUOUS')
      AND delete_authorized_at IS NULL)
    OR
    (cleanup_status IN ('COMPLETED', 'CANCELLED')
      AND lease_expires_at IS NULL AND completed_at IS NOT NULL
      AND failure_kind IS NULL
      AND delete_authorized_at IS NULL)
  ),
  CHECK (lease_expires_at IS NULL OR (
    length(lease_expires_at) = 24
      AND lease_expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
      AND strftime('%Y-%m-%dT%H:%M:%fZ', lease_expires_at, '+0 days') IS lease_expires_at
  )),
  CHECK (delete_authorized_at IS NULL OR (
    length(delete_authorized_at) = 24
      AND delete_authorized_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
      AND strftime('%Y-%m-%dT%H:%M:%fZ', delete_authorized_at, '+0 days') IS delete_authorized_at
      AND delete_authorized_at >= created_at
  )),
  CHECK (length(created_at) = 24
    AND created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 days') IS created_at),
  CHECK (length(updated_at) = 24
    AND updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0 days') IS updated_at),
  CHECK (length(clock_floor_at) = 24
    AND clock_floor_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', clock_floor_at, '+0 days') IS clock_floor_at),
  CHECK (completed_at IS NULL OR (
    length(completed_at) = 24
      AND completed_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
      AND strftime('%Y-%m-%dT%H:%M:%fZ', completed_at, '+0 days') IS completed_at
  )),
  CHECK (updated_at >= created_at AND clock_floor_at >= created_at),
  CHECK (completed_at IS NULL OR completed_at >= created_at)
);

CREATE INDEX idx_gallery_business_cleanup_lease
  ON gallery_business_idempotency_cleanup (lease_expires_at, cleanup_status);
CREATE INDEX idx_gallery_business_cleanup_recovery
  ON gallery_business_idempotency_cleanup (cleanup_status, updated_at)
  WHERE cleanup_status IN ('RECOVERY', 'QUARANTINED');

CREATE TRIGGER gallery_business_cleanup_identity_immutable
BEFORE UPDATE ON gallery_business_idempotency_cleanup
WHEN NEW.operation != OLD.operation
  OR NEW.scope_id != OLD.scope_id
  OR NEW.idempotency_key_digest != OLD.idempotency_key_digest
  OR NEW.attempt_generation != OLD.attempt_generation
  OR NEW.exact_object_key != OLD.exact_object_key
  OR NEW.created_at != OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'immutable cleanup identity');
END;

-- A cleanup row is born as an unauthorized generation-one claim. A later
-- adapter may implement takeover only after it supplies a trustworthy,
-- persisted time fence; this foundation deliberately rejects takeover.
CREATE TRIGGER gallery_business_cleanup_initial_claim_only
BEFORE INSERT ON gallery_business_idempotency_cleanup
WHEN NEW.cleanup_status != 'CLAIMED'
  OR NEW.cleanup_generation != 1
  OR NEW.delete_authorized_at IS NOT NULL
  OR NEW.delete_authorized_owner_id IS NOT NULL
  OR NEW.delete_authorized_generation IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'cleanup must start as unauthorized generation-one claim');
END;

CREATE TRIGGER gallery_business_cleanup_takeover_disabled
BEFORE UPDATE ON gallery_business_idempotency_cleanup
WHEN NEW.cleanup_owner_id != OLD.cleanup_owner_id
  OR NEW.cleanup_generation != OLD.cleanup_generation
  OR (NEW.cleanup_status = 'CLAIMED'
    AND NEW.lease_expires_at IS NOT OLD.lease_expires_at)
BEGIN
  SELECT RAISE(ABORT, 'cleanup takeover requires trusted persistent fencing');
END;

CREATE TRIGGER gallery_business_cleanup_clock_monotonic
BEFORE UPDATE ON gallery_business_idempotency_cleanup
WHEN NEW.updated_at < OLD.updated_at
  OR NEW.clock_floor_at < OLD.clock_floor_at
BEGIN
  SELECT RAISE(ABORT, 'cleanup clock cannot move backwards');
END;

CREATE TRIGGER gallery_business_cleanup_transition_guard
BEFORE UPDATE ON gallery_business_idempotency_cleanup
WHEN NOT (
  (OLD.cleanup_status = 'CLAIMED' AND NEW.cleanup_status IN (
    'CLAIMED', 'RECOVERY', 'QUARANTINED', 'COMPLETED', 'CANCELLED'
  ))
)
BEGIN
  SELECT RAISE(ABORT, 'invalid cleanup state transition');
END;

CREATE TRIGGER gallery_business_cleanup_completion_requires_authorization
BEFORE UPDATE ON gallery_business_idempotency_cleanup
WHEN OLD.cleanup_status = 'CLAIMED'
  AND NEW.cleanup_status = 'COMPLETED'
  AND OLD.delete_authorized_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'cleanup completion requires prior delete authorization');
END;

-- Completion stays disabled until a D1 adapter can supply and atomically
-- verify a trustworthy persistent lease clock. Authorization alone is not
-- permission to finalize an external R2 delete.
CREATE TRIGGER gallery_business_cleanup_completion_disabled_insert
BEFORE INSERT ON gallery_business_idempotency_cleanup
WHEN NEW.cleanup_status = 'COMPLETED'
BEGIN
  SELECT RAISE(ABORT, 'cleanup completion is not enabled');
END;

CREATE TRIGGER gallery_business_cleanup_completion_disabled_update
BEFORE UPDATE ON gallery_business_idempotency_cleanup
WHEN NEW.cleanup_status = 'COMPLETED'
BEGIN
  SELECT RAISE(ABORT, 'cleanup completion is not enabled');
END;

CREATE TRIGGER gallery_business_cleanup_authorization_guard
BEFORE UPDATE ON gallery_business_idempotency_cleanup
WHEN
  -- Existing authorization is immutable until it is atomically revoked.
  (OLD.delete_authorized_at IS NOT NULL
    AND NEW.delete_authorized_at IS NOT NULL
    AND (NEW.delete_authorized_at != OLD.delete_authorized_at
      OR NEW.delete_authorized_owner_id != OLD.delete_authorized_owner_id
      OR NEW.delete_authorized_generation != OLD.delete_authorized_generation))
  OR
  -- A new authorization must use a fresh persisted clock fence belonging to
  -- the current claim. Provenance of that clock remains an adapter duty.
  (OLD.delete_authorized_at IS NULL
    AND NEW.delete_authorized_at IS NOT NULL
    AND (OLD.cleanup_status != 'CLAIMED'
      OR NEW.cleanup_status != 'CLAIMED'
      OR NEW.delete_authorized_at != NEW.clock_floor_at
      OR NEW.clock_floor_at <= OLD.clock_floor_at
      OR NEW.delete_authorized_at >= NEW.lease_expires_at))
BEGIN
  SELECT RAISE(ABORT, 'invalid cleanup delete authorization transition');
END;

CREATE TRIGGER gallery_business_cleanup_terminal_immutable
BEFORE UPDATE ON gallery_business_idempotency_cleanup
WHEN OLD.cleanup_status IN ('RECOVERY', 'QUARANTINED', 'COMPLETED', 'CANCELLED')
BEGIN
  SELECT RAISE(ABORT, 'terminal or recovery cleanup row');
END;

-- Cleanup rows are fencing records. No lifecycle state may be erased and
-- recreated; retention/purge requires a separately reviewed future design.
CREATE TRIGGER gallery_business_cleanup_delete_disabled
BEFORE DELETE ON gallery_business_idempotency_cleanup
BEGIN
  SELECT RAISE(ABORT, 'cleanup deletion is not enabled');
END;
