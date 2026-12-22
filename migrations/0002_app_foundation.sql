-- Additive: nothing is dropped. SQLite cannot alter a CHECK, so `jobs` is renamed to
-- `jobs_legacy_0001` (kept as a backup) and its rows are copied into a new `jobs`.

-- Authentication. `users.email` stays NOT NULL; bootstrap supplies a placeholder address.
ALTER TABLE users ADD COLUMN username TEXT;
ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member'));
CREATE UNIQUE INDEX users_username_uidx ON users(username COLLATE NOCASE) WHERE username IS NOT NULL;
CREATE UNIQUE INDEX users_single_owner_uidx ON users(role) WHERE role = 'owner';
ALTER TABLE sessions ADD COLUMN revoked_at TEXT;
CREATE TABLE login_attempts (
  key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  window_started_at TEXT NOT NULL,
  locked_until TEXT
);

-- Notes. `files.current_version` is the revision; `files.parent_id` holds folders.
-- UNIQUE(vault_id, path) still covers deleted rows, so a soft delete moves `path` aside
-- and records the original in `trashed_path`.
ALTER TABLE vaults ADD COLUMN deleted_at TEXT;
ALTER TABLE files ADD COLUMN content TEXT CHECK (content IS NULL OR length(CAST(content AS BLOB)) <= 524288);
ALTER TABLE files ADD COLUMN deleted_at TEXT;
ALTER TABLE files ADD COLUMN trashed_path TEXT;
ALTER TABLE file_versions ADD COLUMN content TEXT CHECK (content IS NULL OR length(CAST(content AS BLOB)) <= 524288);

-- Jobs
ALTER TABLE jobs RENAME TO jobs_legacy_0001;
CREATE TABLE worker_credentials (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  secret_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at TEXT,
  revoked_at TEXT,
  last_used_at TEXT
);
CREATE INDEX worker_credentials_user_idx ON worker_credentials(user_id);
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('vault_import', 'vault_export', 'backup', 'restore', 'reindex')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN
    ('awaiting_input', 'queued', 'running', 'paused', 'cancelling', 'cancelled', 'succeeded', 'failed')),
  params_json TEXT NOT NULL DEFAULT '{}',
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  run_after TEXT,
  lease_token_hash TEXT,
  lease_expires_at TEXT,
  worker_credential_id TEXT REFERENCES worker_credentials(id) ON DELETE SET NULL,
  worker_id TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
  progress_current INTEGER NOT NULL DEFAULT 0,
  progress_total INTEGER,
  progress_json TEXT NOT NULL DEFAULT '{}',
  checkpoint_seq INTEGER NOT NULL DEFAULT 0 CHECK (checkpoint_seq >= 0),
  checkpoint_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT,
  error_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  started_at TEXT,
  finished_at TEXT
);
-- Old `running` rows had no lease, so they go back to the queue.
INSERT INTO jobs (id, user_id, kind, status, progress_current, progress_total, checkpoint_json,
  error_json, created_at, updated_at)
SELECT id, user_id, kind,
  CASE status WHEN 'completed' THEN 'succeeded' WHEN 'running' THEN 'queued' ELSE status END,
  progress_current, progress_total, checkpoint_json,
  CASE WHEN error_message IS NULL THEN NULL
    ELSE json_object('code', 'legacy_error', 'message', error_message) END,
  created_at, updated_at
FROM jobs_legacy_0001;
CREATE INDEX jobs_owner_status_idx ON jobs(user_id, status);
CREATE INDEX jobs_claim_idx ON jobs(user_id, status, run_after, created_at);
CREATE INDEX jobs_lease_idx ON jobs(status, lease_expires_at);
CREATE TABLE idempotency_keys (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (scope, key)
);

-- Storage metadata (no provider is implemented yet)
CREATE TABLE storage_objects (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  part_size INTEGER NOT NULL CHECK (part_size BETWEEN 1 AND 16777216),
  parts_total INTEGER NOT NULL CHECK (parts_total >= 0),
  integrity TEXT NOT NULL DEFAULT 'pending'
    CHECK (integrity IN ('pending', 'uploaded', 'size_checked', 'hash_verified', 'failed')),
  verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX storage_objects_owner_hash_idx ON storage_objects(user_id, sha256);
-- One row per part and provider, so a second copy needs no schema change.
CREATE TABLE storage_object_parts (
  object_id TEXT NOT NULL REFERENCES storage_objects(id) ON DELETE CASCADE,
  part_number INTEGER NOT NULL CHECK (part_number >= 1),
  provider TEXT NOT NULL,
  provider_ref TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 0 AND 16777216),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (object_id, part_number, provider)
);
CREATE TABLE upload_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  object_id TEXT NOT NULL REFERENCES storage_objects(id) ON DELETE CASCADE,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'completed', 'aborted', 'expired')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX upload_sessions_owner_idx ON upload_sessions(user_id, state);
CREATE INDEX upload_sessions_object_idx ON upload_sessions(object_id);
ALTER TABLE files ADD COLUMN storage_object_id TEXT REFERENCES storage_objects(id);
ALTER TABLE file_versions ADD COLUMN storage_object_id TEXT REFERENCES storage_objects(id);
