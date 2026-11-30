-- Forward-only repair for D1/workerd LIKE_OR_GLOB_PATTERN_TOO_COMPLEX.

-- Keep migrations 0001-0005 immutable; preserve all data, indexes, triggers, and foreign keys.

DROP INDEX "idx_gallery_admin_preview_attempt_status";

DROP INDEX "idx_gallery_admin_preview_status";

DROP INDEX "idx_gallery_business_attempt_identity_key";

DROP INDEX "idx_gallery_business_attempt_lease";

DROP INDEX "idx_gallery_business_attempt_submission";

DROP INDEX "idx_gallery_business_cleanup_lease";

DROP INDEX "idx_gallery_business_cleanup_recovery";

DROP INDEX "idx_gallery_business_idempotency_audit";

DROP INDEX "idx_gallery_business_idempotency_expiry";

DROP INDEX "idx_gallery_business_idempotency_mutation";

DROP INDEX "idx_gallery_business_idempotency_recovery";

DROP INDEX "idx_gallery_business_idempotency_resource";

DROP TRIGGER "gallery_admin_preview_attempt_claimed_source_insert_guard";

DROP TRIGGER "gallery_admin_preview_attempt_claimed_source_update_guard";

DROP TRIGGER "gallery_admin_preview_attempt_delete_disabled";

DROP TRIGGER "gallery_admin_preview_attempt_insert_guard";

DROP TRIGGER "gallery_admin_preview_attempt_record_claim";

DROP TRIGGER "gallery_admin_preview_attempt_record_completion";

DROP TRIGGER "gallery_admin_preview_attempt_record_retirement";

DROP TRIGGER "gallery_admin_preview_attempt_update_guard";

DROP TRIGGER "gallery_admin_preview_audit_insert_guard";

DROP TRIGGER "gallery_admin_preview_audit_record_initialization";

DROP TRIGGER "gallery_admin_preview_audit_record_transition";

DROP TRIGGER "gallery_admin_preview_audit_update_guard";

DROP TRIGGER "gallery_admin_preview_claimed_source_insert_guard";

DROP TRIGGER "gallery_admin_preview_claimed_source_transition_guard";

DROP TRIGGER "gallery_admin_preview_delete_disabled";

DROP TRIGGER "gallery_admin_preview_insert_guard";

DROP TRIGGER "gallery_admin_preview_transition_guard";

DROP TRIGGER "gallery_business_attempt_delete_disabled";

DROP TRIGGER "gallery_business_attempt_identity_immutable";

DROP TRIGGER "gallery_business_attempt_terminal_immutable";

DROP TRIGGER "gallery_business_cleanup_authorization_guard";

DROP TRIGGER "gallery_business_cleanup_clock_monotonic";

DROP TRIGGER "gallery_business_cleanup_completion_disabled_insert";

DROP TRIGGER "gallery_business_cleanup_completion_disabled_update";

DROP TRIGGER "gallery_business_cleanup_completion_requires_authorization";

DROP TRIGGER "gallery_business_cleanup_delete_disabled";

DROP TRIGGER "gallery_business_cleanup_identity_immutable";

DROP TRIGGER "gallery_business_cleanup_initial_claim_only";

DROP TRIGGER "gallery_business_cleanup_takeover_disabled";

DROP TRIGGER "gallery_business_cleanup_terminal_immutable";

DROP TRIGGER "gallery_business_cleanup_transition_guard";

DROP TRIGGER "gallery_business_idempotency_delete_disabled";

DROP TRIGGER "gallery_business_idempotency_identity_immutable";

DROP TRIGGER "gallery_business_idempotency_terminal_immutable";

ALTER TABLE "gallery_business_idempotency" RENAME TO "gallery_business_idempotency__0006_old";

ALTER TABLE "gallery_business_idempotency_attempts" RENAME TO "gallery_business_idempotency_attempts__0006_old";

ALTER TABLE "gallery_business_idempotency_cleanup" RENAME TO "gallery_business_idempotency_cleanup__0006_old";

ALTER TABLE "gallery_admin_preview_derivatives" RENAME TO "gallery_admin_preview_derivatives__0006_old";

ALTER TABLE "gallery_admin_preview_attempts" RENAME TO "gallery_admin_preview_attempts__0006_old";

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
    AND substr(created_at, 5, 1) = '-'
    AND substr(created_at, 8, 1) = '-'
    AND substr(created_at, 11, 1) = 'T'
    AND substr(created_at, 14, 1) = ':'
    AND substr(created_at, 17, 1) = ':'
    AND substr(created_at, 20, 1) = '.'
    AND substr(created_at, 24, 1) = 'Z'
    AND substr(created_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(created_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 21, 3) GLOB '[0-9][0-9][0-9]'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 days') IS created_at),
  CHECK (length(updated_at) = 24
    AND substr(updated_at, 5, 1) = '-'
    AND substr(updated_at, 8, 1) = '-'
    AND substr(updated_at, 11, 1) = 'T'
    AND substr(updated_at, 14, 1) = ':'
    AND substr(updated_at, 17, 1) = ':'
    AND substr(updated_at, 20, 1) = '.'
    AND substr(updated_at, 24, 1) = 'Z'
    AND substr(updated_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(updated_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 21, 3) GLOB '[0-9][0-9][0-9]'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0 days') IS updated_at),
  CHECK (length(expires_at) = 24
    AND substr(expires_at, 5, 1) = '-'
    AND substr(expires_at, 8, 1) = '-'
    AND substr(expires_at, 11, 1) = 'T'
    AND substr(expires_at, 14, 1) = ':'
    AND substr(expires_at, 17, 1) = ':'
    AND substr(expires_at, 20, 1) = '.'
    AND substr(expires_at, 24, 1) = 'Z'
    AND substr(expires_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(expires_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(expires_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(expires_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(expires_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(expires_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(expires_at, 21, 3) GLOB '[0-9][0-9][0-9]'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', expires_at, '+0 days') IS expires_at),
  CHECK (length(clock_floor_at) = 24
    AND substr(clock_floor_at, 5, 1) = '-'
    AND substr(clock_floor_at, 8, 1) = '-'
    AND substr(clock_floor_at, 11, 1) = 'T'
    AND substr(clock_floor_at, 14, 1) = ':'
    AND substr(clock_floor_at, 17, 1) = ':'
    AND substr(clock_floor_at, 20, 1) = '.'
    AND substr(clock_floor_at, 24, 1) = 'Z'
    AND substr(clock_floor_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(clock_floor_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(clock_floor_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(clock_floor_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(clock_floor_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(clock_floor_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(clock_floor_at, 21, 3) GLOB '[0-9][0-9][0-9]'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', clock_floor_at, '+0 days') IS clock_floor_at),
  CHECK (completed_at IS NULL OR (
    length(completed_at) = 24
      AND substr(completed_at, 5, 1) = '-'
    AND substr(completed_at, 8, 1) = '-'
    AND substr(completed_at, 11, 1) = 'T'
    AND substr(completed_at, 14, 1) = ':'
    AND substr(completed_at, 17, 1) = ':'
    AND substr(completed_at, 20, 1) = '.'
    AND substr(completed_at, 24, 1) = 'Z'
    AND substr(completed_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(completed_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 21, 3) GLOB '[0-9][0-9][0-9]'
      AND strftime('%Y-%m-%dT%H:%M:%fZ', completed_at, '+0 days') IS completed_at
  )),
  CHECK (token_expires_at IS NULL OR (
    length(token_expires_at) = 24
      AND substr(token_expires_at, 5, 1) = '-'
    AND substr(token_expires_at, 8, 1) = '-'
    AND substr(token_expires_at, 11, 1) = 'T'
    AND substr(token_expires_at, 14, 1) = ':'
    AND substr(token_expires_at, 17, 1) = ':'
    AND substr(token_expires_at, 20, 1) = '.'
    AND substr(token_expires_at, 24, 1) = 'Z'
    AND substr(token_expires_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(token_expires_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(token_expires_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(token_expires_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(token_expires_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(token_expires_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(token_expires_at, 21, 3) GLOB '[0-9][0-9][0-9]'
      AND strftime('%Y-%m-%dT%H:%M:%fZ', token_expires_at, '+0 days') IS token_expires_at
  )),
  CHECK (updated_at >= created_at AND expires_at > created_at AND clock_floor_at >= created_at),
  CHECK (completed_at IS NULL OR completed_at >= created_at),
  CHECK (token_expires_at IS NULL OR (token_expires_at > created_at AND expires_at >= token_expires_at))
);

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
    AND substr(lease_expires_at, 5, 1) = '-'
    AND substr(lease_expires_at, 8, 1) = '-'
    AND substr(lease_expires_at, 11, 1) = 'T'
    AND substr(lease_expires_at, 14, 1) = ':'
    AND substr(lease_expires_at, 17, 1) = ':'
    AND substr(lease_expires_at, 20, 1) = '.'
    AND substr(lease_expires_at, 24, 1) = 'Z'
    AND substr(lease_expires_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(lease_expires_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(lease_expires_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(lease_expires_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(lease_expires_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(lease_expires_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(lease_expires_at, 21, 3) GLOB '[0-9][0-9][0-9]'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', lease_expires_at, '+0 days') IS lease_expires_at),
  CHECK (length(created_at) = 24
    AND substr(created_at, 5, 1) = '-'
    AND substr(created_at, 8, 1) = '-'
    AND substr(created_at, 11, 1) = 'T'
    AND substr(created_at, 14, 1) = ':'
    AND substr(created_at, 17, 1) = ':'
    AND substr(created_at, 20, 1) = '.'
    AND substr(created_at, 24, 1) = 'Z'
    AND substr(created_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(created_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 21, 3) GLOB '[0-9][0-9][0-9]'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 days') IS created_at),
  CHECK (length(updated_at) = 24
    AND substr(updated_at, 5, 1) = '-'
    AND substr(updated_at, 8, 1) = '-'
    AND substr(updated_at, 11, 1) = 'T'
    AND substr(updated_at, 14, 1) = ':'
    AND substr(updated_at, 17, 1) = ':'
    AND substr(updated_at, 20, 1) = '.'
    AND substr(updated_at, 24, 1) = 'Z'
    AND substr(updated_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(updated_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 21, 3) GLOB '[0-9][0-9][0-9]'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0 days') IS updated_at),
  CHECK (lease_expires_at > created_at AND updated_at >= created_at)
);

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
      AND substr(lease_expires_at, 5, 1) = '-'
    AND substr(lease_expires_at, 8, 1) = '-'
    AND substr(lease_expires_at, 11, 1) = 'T'
    AND substr(lease_expires_at, 14, 1) = ':'
    AND substr(lease_expires_at, 17, 1) = ':'
    AND substr(lease_expires_at, 20, 1) = '.'
    AND substr(lease_expires_at, 24, 1) = 'Z'
    AND substr(lease_expires_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(lease_expires_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(lease_expires_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(lease_expires_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(lease_expires_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(lease_expires_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(lease_expires_at, 21, 3) GLOB '[0-9][0-9][0-9]'
      AND strftime('%Y-%m-%dT%H:%M:%fZ', lease_expires_at, '+0 days') IS lease_expires_at
  )),
  CHECK (delete_authorized_at IS NULL OR (
    length(delete_authorized_at) = 24
      AND substr(delete_authorized_at, 5, 1) = '-'
    AND substr(delete_authorized_at, 8, 1) = '-'
    AND substr(delete_authorized_at, 11, 1) = 'T'
    AND substr(delete_authorized_at, 14, 1) = ':'
    AND substr(delete_authorized_at, 17, 1) = ':'
    AND substr(delete_authorized_at, 20, 1) = '.'
    AND substr(delete_authorized_at, 24, 1) = 'Z'
    AND substr(delete_authorized_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(delete_authorized_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(delete_authorized_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(delete_authorized_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(delete_authorized_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(delete_authorized_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(delete_authorized_at, 21, 3) GLOB '[0-9][0-9][0-9]'
      AND strftime('%Y-%m-%dT%H:%M:%fZ', delete_authorized_at, '+0 days') IS delete_authorized_at
      AND delete_authorized_at >= created_at
  )),
  CHECK (length(created_at) = 24
    AND substr(created_at, 5, 1) = '-'
    AND substr(created_at, 8, 1) = '-'
    AND substr(created_at, 11, 1) = 'T'
    AND substr(created_at, 14, 1) = ':'
    AND substr(created_at, 17, 1) = ':'
    AND substr(created_at, 20, 1) = '.'
    AND substr(created_at, 24, 1) = 'Z'
    AND substr(created_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(created_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 21, 3) GLOB '[0-9][0-9][0-9]'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 days') IS created_at),
  CHECK (length(updated_at) = 24
    AND substr(updated_at, 5, 1) = '-'
    AND substr(updated_at, 8, 1) = '-'
    AND substr(updated_at, 11, 1) = 'T'
    AND substr(updated_at, 14, 1) = ':'
    AND substr(updated_at, 17, 1) = ':'
    AND substr(updated_at, 20, 1) = '.'
    AND substr(updated_at, 24, 1) = 'Z'
    AND substr(updated_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(updated_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 21, 3) GLOB '[0-9][0-9][0-9]'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0 days') IS updated_at),
  CHECK (length(clock_floor_at) = 24
    AND substr(clock_floor_at, 5, 1) = '-'
    AND substr(clock_floor_at, 8, 1) = '-'
    AND substr(clock_floor_at, 11, 1) = 'T'
    AND substr(clock_floor_at, 14, 1) = ':'
    AND substr(clock_floor_at, 17, 1) = ':'
    AND substr(clock_floor_at, 20, 1) = '.'
    AND substr(clock_floor_at, 24, 1) = 'Z'
    AND substr(clock_floor_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(clock_floor_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(clock_floor_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(clock_floor_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(clock_floor_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(clock_floor_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(clock_floor_at, 21, 3) GLOB '[0-9][0-9][0-9]'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', clock_floor_at, '+0 days') IS clock_floor_at),
  CHECK (completed_at IS NULL OR (
    length(completed_at) = 24
      AND substr(completed_at, 5, 1) = '-'
    AND substr(completed_at, 8, 1) = '-'
    AND substr(completed_at, 11, 1) = 'T'
    AND substr(completed_at, 14, 1) = ':'
    AND substr(completed_at, 17, 1) = ':'
    AND substr(completed_at, 20, 1) = '.'
    AND substr(completed_at, 24, 1) = 'Z'
    AND substr(completed_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(completed_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 21, 3) GLOB '[0-9][0-9][0-9]'
      AND strftime('%Y-%m-%dT%H:%M:%fZ', completed_at, '+0 days') IS completed_at
  )),
  CHECK (updated_at >= created_at AND clock_floor_at >= created_at),
  CHECK (completed_at IS NULL OR completed_at >= created_at)
);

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
  completed_at TEXT, claimed_source_sha256 TEXT
  CHECK (claimed_source_sha256 IS NULL OR (
    length(claimed_source_sha256) = 64
    AND claimed_source_sha256 NOT GLOB '*[^0-9a-f]*'
  )), last_audit_event_id TEXT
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
  )), last_actor_type TEXT
  CHECK (last_actor_type IS NULL OR last_actor_type IN ('admin', 'system')), last_actor_id TEXT, last_request_id TEXT
  CHECK (last_request_id IS NULL OR (
    length(last_request_id) BETWEEN 16 AND 128
    AND substr(last_request_id, 1, 1) GLOB '[A-Za-z0-9]'
    AND last_request_id NOT GLOB '*[^A-Za-z0-9_-]*'
  )), last_audit_action TEXT
  CHECK (last_audit_action IS NULL OR last_audit_action IN (
    'preview.initialized',
    'preview.processing_claimed',
    'preview.processing_failed',
    'preview.ready',
    'preview.retired'
  )), last_mutation_id TEXT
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
  )),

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
    AND substr(created_at, 5, 1) = '-'
    AND substr(created_at, 8, 1) = '-'
    AND substr(created_at, 11, 1) = 'T'
    AND substr(created_at, 14, 1) = ':'
    AND substr(created_at, 17, 1) = ':'
    AND substr(created_at, 20, 1) = '.'
    AND substr(created_at, 24, 1) = 'Z'
    AND substr(created_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(created_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 21, 3) GLOB '[0-9][0-9][0-9]'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 days') IS created_at),
  CHECK (length(updated_at) = 24
    AND substr(updated_at, 5, 1) = '-'
    AND substr(updated_at, 8, 1) = '-'
    AND substr(updated_at, 11, 1) = 'T'
    AND substr(updated_at, 14, 1) = ':'
    AND substr(updated_at, 17, 1) = ':'
    AND substr(updated_at, 20, 1) = '.'
    AND substr(updated_at, 24, 1) = 'Z'
    AND substr(updated_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(updated_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 21, 3) GLOB '[0-9][0-9][0-9]'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0 days') IS updated_at),
  CHECK (completed_at IS NULL OR (
    length(completed_at) = 24
    AND substr(completed_at, 5, 1) = '-'
    AND substr(completed_at, 8, 1) = '-'
    AND substr(completed_at, 11, 1) = 'T'
    AND substr(completed_at, 14, 1) = ':'
    AND substr(completed_at, 17, 1) = ':'
    AND substr(completed_at, 20, 1) = '.'
    AND substr(completed_at, 24, 1) = 'Z'
    AND substr(completed_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(completed_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 21, 3) GLOB '[0-9][0-9][0-9]'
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
  completed_at TEXT, claimed_source_sha256 TEXT
  CHECK (claimed_source_sha256 IS NULL OR (
    length(claimed_source_sha256) = 64
    AND claimed_source_sha256 NOT GLOB '*[^0-9a-f]*'
  )),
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
    AND substr(created_at, 5, 1) = '-'
    AND substr(created_at, 8, 1) = '-'
    AND substr(created_at, 11, 1) = 'T'
    AND substr(created_at, 14, 1) = ':'
    AND substr(created_at, 17, 1) = ':'
    AND substr(created_at, 20, 1) = '.'
    AND substr(created_at, 24, 1) = 'Z'
    AND substr(created_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(created_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(created_at, 21, 3) GLOB '[0-9][0-9][0-9]'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 days') IS created_at),
  CHECK (length(updated_at) = 24
    AND substr(updated_at, 5, 1) = '-'
    AND substr(updated_at, 8, 1) = '-'
    AND substr(updated_at, 11, 1) = 'T'
    AND substr(updated_at, 14, 1) = ':'
    AND substr(updated_at, 17, 1) = ':'
    AND substr(updated_at, 20, 1) = '.'
    AND substr(updated_at, 24, 1) = 'Z'
    AND substr(updated_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(updated_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(updated_at, 21, 3) GLOB '[0-9][0-9][0-9]'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0 days') IS updated_at),
  CHECK (completed_at IS NULL OR (
    length(completed_at) = 24
    AND substr(completed_at, 5, 1) = '-'
    AND substr(completed_at, 8, 1) = '-'
    AND substr(completed_at, 11, 1) = 'T'
    AND substr(completed_at, 14, 1) = ':'
    AND substr(completed_at, 17, 1) = ':'
    AND substr(completed_at, 20, 1) = '.'
    AND substr(completed_at, 24, 1) = 'Z'
    AND substr(completed_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(completed_at, 6, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 9, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 12, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 15, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 18, 2) GLOB '[0-9][0-9]'
    AND substr(completed_at, 21, 3) GLOB '[0-9][0-9][0-9]'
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

CREATE INDEX idx_gallery_admin_preview_attempt_status
  ON gallery_admin_preview_attempts(attempt_status, updated_at, photo_id, version);

CREATE INDEX idx_gallery_admin_preview_status
  ON gallery_admin_preview_derivatives(status, updated_at, photo_id);

CREATE UNIQUE INDEX idx_gallery_business_attempt_identity_key
  ON gallery_business_idempotency_attempts (
    operation, scope_id, idempotency_key_digest, generation, exact_object_key
  );

CREATE INDEX idx_gallery_business_attempt_lease
  ON gallery_business_idempotency_attempts (lease_expires_at, attempt_status);

CREATE INDEX idx_gallery_business_attempt_submission
  ON gallery_business_idempotency_attempts (submission_id, attempt_status);

CREATE INDEX idx_gallery_business_cleanup_lease
  ON gallery_business_idempotency_cleanup (lease_expires_at, cleanup_status);

CREATE INDEX idx_gallery_business_cleanup_recovery
  ON gallery_business_idempotency_cleanup (cleanup_status, updated_at)
  WHERE cleanup_status IN ('RECOVERY', 'QUARANTINED');

CREATE UNIQUE INDEX idx_gallery_business_idempotency_audit
  ON gallery_business_idempotency (audit_id) WHERE audit_id IS NOT NULL;

CREATE INDEX idx_gallery_business_idempotency_expiry
  ON gallery_business_idempotency (expires_at, status);

CREATE UNIQUE INDEX idx_gallery_business_idempotency_mutation
  ON gallery_business_idempotency (mutation_id) WHERE mutation_id IS NOT NULL;

CREATE INDEX idx_gallery_business_idempotency_recovery
  ON gallery_business_idempotency (status, updated_at)
  WHERE status IN ('RECOVERY', 'QUARANTINED');

CREATE INDEX idx_gallery_business_idempotency_resource
  ON gallery_business_idempotency (operation, resource_id);

INSERT INTO "gallery_business_idempotency" ("operation", "scope_id", "idempotency_key_digest", "request_hash", "status", "resource_id", "mutation_id", "audit_id", "token_key_version", "token_expires_at", "winner_generation", "winner_object_key", "failure_kind", "created_at", "updated_at", "completed_at", "expires_at", "clock_floor_at")
SELECT "operation", "scope_id", "idempotency_key_digest", "request_hash", "status", "resource_id", "mutation_id", "audit_id", "token_key_version", "token_expires_at", "winner_generation", "winner_object_key", "failure_kind", "created_at", "updated_at", "completed_at", "expires_at", "clock_floor_at" FROM "gallery_business_idempotency__0006_old";

INSERT INTO "gallery_business_idempotency_attempts" ("operation", "scope_id", "idempotency_key_digest", "generation", "attempt_id", "submission_id", "owner_id", "lease_expires_at", "exact_object_key", "put_outcome", "attempt_status", "created_at", "updated_at")
SELECT "operation", "scope_id", "idempotency_key_digest", "generation", "attempt_id", "submission_id", "owner_id", "lease_expires_at", "exact_object_key", "put_outcome", "attempt_status", "created_at", "updated_at" FROM "gallery_business_idempotency_attempts__0006_old";

INSERT INTO "gallery_business_idempotency_cleanup" ("operation", "scope_id", "idempotency_key_digest", "attempt_generation", "exact_object_key", "cleanup_status", "cleanup_owner_id", "cleanup_generation", "lease_expires_at", "delete_authorized_at", "delete_authorized_owner_id", "delete_authorized_generation", "failure_kind", "created_at", "updated_at", "completed_at", "clock_floor_at")
SELECT "operation", "scope_id", "idempotency_key_digest", "attempt_generation", "exact_object_key", "cleanup_status", "cleanup_owner_id", "cleanup_generation", "lease_expires_at", "delete_authorized_at", "delete_authorized_owner_id", "delete_authorized_generation", "failure_kind", "created_at", "updated_at", "completed_at", "clock_floor_at" FROM "gallery_business_idempotency_cleanup__0006_old";

INSERT INTO "gallery_admin_preview_derivatives" ("photo_id", "version", "status", "attempt_id", "object_key", "source_sha256", "mime_type", "byte_length", "width", "height", "error_code", "revision", "created_at", "updated_at", "completed_at", "claimed_source_sha256", "last_audit_event_id", "last_actor_type", "last_actor_id", "last_request_id", "last_audit_action", "last_mutation_id")
SELECT "photo_id", "version", "status", "attempt_id", "object_key", "source_sha256", "mime_type", "byte_length", "width", "height", "error_code", "revision", "created_at", "updated_at", "completed_at", "claimed_source_sha256", "last_audit_event_id", "last_actor_type", "last_actor_id", "last_request_id", "last_audit_action", "last_mutation_id" FROM "gallery_admin_preview_derivatives__0006_old";

INSERT INTO "gallery_admin_preview_attempts" ("photo_id", "version", "attempt_id", "exact_object_key", "attempt_status", "source_sha256", "put_outcome", "created_at", "updated_at", "completed_at", "claimed_source_sha256")
SELECT "photo_id", "version", "attempt_id", "exact_object_key", "attempt_status", "source_sha256", "put_outcome", "created_at", "updated_at", "completed_at", "claimed_source_sha256" FROM "gallery_admin_preview_attempts__0006_old";

DROP TABLE "gallery_business_idempotency_cleanup__0006_old";

DROP TABLE "gallery_business_idempotency_attempts__0006_old";

DROP TABLE "gallery_business_idempotency__0006_old";

DROP TABLE "gallery_admin_preview_attempts__0006_old";

DROP TABLE "gallery_admin_preview_derivatives__0006_old";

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

CREATE TRIGGER gallery_admin_preview_attempt_delete_disabled
BEFORE DELETE ON gallery_admin_preview_attempts
BEGIN
  SELECT RAISE(ABORT, 'admin preview attempt history deletion is not enabled');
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

CREATE TRIGGER gallery_admin_preview_delete_disabled
BEFORE DELETE ON gallery_admin_preview_derivatives
BEGIN
  SELECT RAISE(ABORT, 'admin preview derivative deletion is not enabled');
END;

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

CREATE TRIGGER gallery_business_attempt_delete_disabled
BEFORE DELETE ON gallery_business_idempotency_attempts
BEGIN
  SELECT RAISE(ABORT, 'upload attempt deletion is not enabled');
END;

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

CREATE TRIGGER gallery_business_cleanup_clock_monotonic
BEFORE UPDATE ON gallery_business_idempotency_cleanup
WHEN NEW.updated_at < OLD.updated_at
  OR NEW.clock_floor_at < OLD.clock_floor_at
BEGIN
  SELECT RAISE(ABORT, 'cleanup clock cannot move backwards');
END;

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

CREATE TRIGGER gallery_business_cleanup_completion_requires_authorization
BEFORE UPDATE ON gallery_business_idempotency_cleanup
WHEN OLD.cleanup_status = 'CLAIMED'
  AND NEW.cleanup_status = 'COMPLETED'
  AND OLD.delete_authorized_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'cleanup completion requires prior delete authorization');
END;

CREATE TRIGGER gallery_business_cleanup_delete_disabled
BEFORE DELETE ON gallery_business_idempotency_cleanup
BEGIN
  SELECT RAISE(ABORT, 'cleanup deletion is not enabled');
END;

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

CREATE TRIGGER gallery_business_cleanup_terminal_immutable
BEFORE UPDATE ON gallery_business_idempotency_cleanup
WHEN OLD.cleanup_status IN ('RECOVERY', 'QUARANTINED', 'COMPLETED', 'CANCELLED')
BEGIN
  SELECT RAISE(ABORT, 'terminal or recovery cleanup row');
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

CREATE TRIGGER gallery_business_idempotency_delete_disabled
BEFORE DELETE ON gallery_business_idempotency
BEGIN
  SELECT RAISE(ABORT, 'business idempotency ledger deletion is not enabled');
END;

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


